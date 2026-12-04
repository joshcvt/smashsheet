/**
 * smashsheet (Apps Script): copy recent Smashrun runs into a running-log Google Sheet.
 *
 * Same behavior as ../smashsheet.py. Settings live in CONFIG (Config.js), which
 * is generated from ../config.json by gen-config.js and never committed.
 *
 * Entry points (run from the Apps Script editor):
 *   setup()   one-time: authorizes, installs the daily triggers, and does a dry run
 *   dryRun()  logs what would be added without writing
 *   runSync() what the triggers call; writes to the sheet, emails on failure
 */

var SMASHRUN_API = 'https://api.smashrun.com/v1';
var SMASHRUN_TOKEN_URL = 'https://secure.smashrun.com/oauth2/token';
var DEFAULT_COLUMNS = {date: 'A', run_time: 'B', km: 'C'};
var DEFAULT_RATE_LIMIT = {min_interval_s: 5, max_calls: 20, window_s: 600};
var DEFAULT_TRIGGER_HOURS = [9, 14, 21];
var CALLS_PROP = 'smashrun_calls';
var TOKEN_PROP = 'smashrun_access_token';
var REFRESH_PROP = 'smashrun_refresh_token';

// ------------------------------------------------------------ entry points

function setup() {
  installTriggers();
  dryRun();
}

function installTriggers() {
  var tz = CONFIG.time_zone || Session.getScriptTimeZone();
  var hours = CONFIG.trigger_hours || DEFAULT_TRIGGER_HOURS;
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'runSync') ScriptApp.deleteTrigger(t);
  });
  hours.forEach(function (h) {
    ScriptApp.newTrigger('runSync').timeBased().atHour(h).everyDays(1).inTimezone(tz).create();
  });
  console.log('Installed runSync triggers at hours %s (%s)', hours.join(', '), tz);
}

function dryRun() {
  sync_(true);
}

function runSync() {
  try {
    sync_(false);
  } catch (e) {
    notifyFailure_(e);
    throw e; // also let Google's own trigger-failure email fire
  }
}

// ------------------------------------------------------------ failure email

function notifyFailure_(e) {
  var to = CONFIG.notify_email || Session.getEffectiveUser().getEmail();
  var body = (e && e.stack) || String(e);
  if (e && e.name === 'AuthError') {
    body = e.message + '\n\n' +
      'To fix: get a token at https://api.smashrun.com/v1/explorer (client id "client"), ' +
      'put it in smashrun.access_token in config.json, and run appsscript/push.sh. ' +
      'Or set the script property "' + TOKEN_PROP + '" in the Apps Script editor ' +
      '(Project Settings > Script Properties), which takes priority over config.json.';
  }
  MailApp.sendEmail(to, 'smashsheet failed: ' + ((e && e.message) || e).toString().slice(0, 80), body);
}

function AuthError(message) {
  this.name = 'AuthError';
  this.message = message;
  this.stack = (new Error(message)).stack;
}
AuthError.prototype = Object.create(Error.prototype);

// ------------------------------------------------------------ rate limiting

function rateLimitWait_() {
  var rl = Object.assign({}, DEFAULT_RATE_LIMIT, (CONFIG.smashrun || {}).rate_limit || {});
  var props = PropertiesService.getScriptProperties();
  var lock = LockService.getScriptLock();
  lock.waitLock(60000);
  try {
    var calls = JSON.parse(props.getProperty(CALLS_PROP) || '[]');
    var now = Date.now();
    calls = calls.filter(function (t) { return now - t < rl.window_s * 1000; });
    var delay = 0;
    if (calls.length) delay = calls[calls.length - 1] + rl.min_interval_s * 1000 - now;
    if (calls.length >= rl.max_calls) {
      delay = Math.max(delay, calls[calls.length - rl.max_calls] + rl.window_s * 1000 - now);
    }
    if (delay > 0) Utilities.sleep(Math.ceil(delay));
    calls.push(Date.now());
    props.setProperty(CALLS_PROP, JSON.stringify(calls));
  } finally {
    lock.releaseLock();
  }
}

// ------------------------------------------------------------ smashrun

function accessToken_() {
  return PropertiesService.getScriptProperties().getProperty(TOKEN_PROP) || CONFIG.smashrun.access_token;
}

function refreshToken_() {
  var sr = CONFIG.smashrun;
  var props = PropertiesService.getScriptProperties();
  var refresh = props.getProperty(REFRESH_PROP) || sr.refresh_token;
  if (!sr.client_id || !refresh) return false;
  rateLimitWait_();
  var r = UrlFetchApp.fetch(SMASHRUN_TOKEN_URL, {
    method: 'post',
    payload: {grant_type: 'refresh_token', refresh_token: refresh,
              client_id: sr.client_id, client_secret: sr.client_secret || ''},
    muteHttpExceptions: true
  });
  if (r.getResponseCode() !== 200) {
    console.error('Smashrun token refresh failed: %s %s', r.getResponseCode(), r.getContentText().slice(0, 300));
    return false;
  }
  var tok = JSON.parse(r.getContentText());
  props.setProperty(TOKEN_PROP, tok.access_token);
  if (tok.refresh_token) props.setProperty(REFRESH_PROP, tok.refresh_token);
  return true;
}

function smashrunGet_(path, params) {
  var qs = Object.keys(params || {}).map(function (k) {
    return encodeURIComponent(k) + '=' + encodeURIComponent(params[k]);
  }).join('&');
  var url = SMASHRUN_API + path + (qs ? '?' + qs : '');
  for (var attempt = 1; attempt <= 2; attempt++) {
    rateLimitWait_();
    var r = UrlFetchApp.fetch(url, {
      headers: {Authorization: 'Bearer ' + accessToken_()},
      muteHttpExceptions: true
    });
    var code = r.getResponseCode();
    if (code === 401 && attempt === 1 && refreshToken_()) continue;
    if (code === 401) throw new AuthError('Smashrun rejected the access token (expired?).');
    if (code >= 300) throw new Error('Smashrun ' + path + ' returned ' + code + ': ' + r.getContentText().slice(0, 300));
    return JSON.parse(r.getContentText());
  }
}

function runDetailCache_() {
  var cache = {};
  return function (id) {
    if (!(id in cache)) cache[id] = smashrunGet_('/my/activities/' + id);
    return cache[id];
  };
}

function gpsTrack_(detail) {
  var keys = detail.recordingKeys || [];
  var vals = detail.recordingValues || [];
  var li = keys.indexOf('latitude'), oi = keys.indexOf('longitude');
  if (li < 0 || oi < 0) return [];
  var lats = vals[li], lons = vals[oi], out = [];
  for (var i = 0; i < lats.length; i++) {
    if (lats[i] && lons[i]) out.push([lats[i], lons[i]]);
  }
  return out;
}

function haversineM_(a, b) {
  var rad = Math.PI / 180;
  var dLat = (b[0] - a[0]) * rad, dLon = (b[1] - a[1]) * rad;
  var h = Math.pow(Math.sin(dLat / 2), 2) +
          Math.cos(a[0] * rad) * Math.cos(b[0] * rad) * Math.pow(Math.sin(dLon / 2), 2);
  return 2 * 6371000 * Math.asin(Math.sqrt(h));
}

function matchesStandardRun_(run, getDetail, std) {
  var km = Number(run.distance);
  if (km < std.min_km || km > std.max_km) {
    return [false, 'distance ' + km.toFixed(2) + ' km outside ' + std.min_km + '-' + std.max_km];
  }
  if (std.start_lat == null) return [true, 'distance in band (no start point configured)'];
  if (run.isTreadmill || run.hasDetailsGPS === false) return [false, 'no GPS'];
  var track = gpsTrack_(getDetail(run.activityId));
  if (!track.length) return [false, 'no GPS'];
  var home = [std.start_lat, std.start_lon];
  var startR = std.start_radius_m || 250;
  var endR = std.end_radius_m || startR;
  var dStart = haversineM_(track[0], home);
  if (dStart > startR) return [false, 'started ' + Math.round(dStart) + ' m from standard start'];
  var dEnd = haversineM_(track[track.length - 1], home);
  if (dEnd > endR) return [false, 'ended ' + Math.round(dEnd) + ' m from standard start'];
  var cps = std.checkpoints || [], cpR = std.checkpoint_radius_m || 75, missed = 0, worst = 0;
  cps.forEach(function (cp) {
    var nearest = Infinity;
    for (var i = 0; i < track.length; i++) nearest = Math.min(nearest, haversineM_(track[i], cp));
    worst = Math.max(worst, nearest);
    if (nearest > cpR) missed++;
  });
  if (missed) return [false, 'missed ' + missed + ' of ' + cps.length + ' checkpoints (worst ' + Math.round(worst) + ' m)'];
  return [true, 'start ' + Math.round(dStart) + ' m, end ' + Math.round(dEnd) + ' m, ' +
          cps.length + '/' + cps.length + ' checkpoints (worst ' + Math.round(worst) + ' m)'];
}

// ------------------------------------------------------------ sheet

function colIndex_(letter) {
  var n = 0;
  letter = letter.toUpperCase();
  for (var i = 0; i < letter.length; i++) n = n * 26 + letter.charCodeAt(i) - 64;
  return n - 1;
}

function openSheet_() {
  var g = CONFIG.google;
  var ss = SpreadsheetApp.openById(g.spreadsheet_id);
  var sheet = ss.getSheetByName(g.sheet_name || 'Sheet1');
  if (!sheet) throw new Error('No tab named "' + g.sheet_name + '" in the spreadsheet');
  return {sheet: sheet, tz: ss.getSpreadsheetTimeZone()};
}

/** Rows 2+ as {row, date: 'YYYY-MM-DD'|null, run_time, copy: {col: value}}. */
function readRows_(sh, layout) {
  var cols = Object.assign({}, DEFAULT_COLUMNS, layout.columns || {});
  var copyCols = layout.copy_from_previous_row || [];
  var last = sh.sheet.getLastRow();
  if (last < 2) return [];
  var width = Math.max.apply(null, [cols.date, cols.run_time].concat(copyCols).map(colIndex_)) + 1;
  var values = sh.sheet.getRange(2, 1, last - 1, width).getValues();
  return values.map(function (v, i) {
    var a = v[colIndex_(cols.date)];
    var copy = {};
    copyCols.forEach(function (c) { copy[c] = v[colIndex_(c)]; });
    return {
      row: i + 2,
      date: a instanceof Date ? Utilities.formatDate(a, sh.tz, 'yyyy-MM-dd') : null,
      run_time: v[colIndex_(cols.run_time)],
      copy: copy
    };
  });
}

function writeRun_(sh, layout, target, prev, deltaDays, runTime, km, extra) {
  var cols = Object.assign({}, DEFAULT_COLUMNS, layout.columns || {});
  var values = {};
  // chain the date off the previous row so pre-filled future dates follow
  values[cols.date] = '=' + cols.date + prev.row + '+' + deltaDays;
  values[cols.run_time] = runTime;
  values[cols.km] = km;
  Object.keys(prev.copy).forEach(function (c) { values[c] = prev.copy[c]; });
  var formulas = layout.row_formulas || {};
  Object.keys(formulas).forEach(function (c) { values[c] = formulas[c].split('{r}').join(String(target)); });
  Object.keys(extra).forEach(function (c) { values[c] = extra[c]; });
  Object.keys(values).forEach(function (c) {
    sh.sheet.getRange(c + target).setValue(values[c]); // strings are parsed as if typed
  });
}

// ------------------------------------------------------------ sync

function fmtDuration_(seconds) {
  seconds = Math.round(seconds);
  var h = Math.floor(seconds / 3600), m = Math.floor(seconds % 3600 / 60), s = seconds % 60;
  return h + ':' + ('0' + m).slice(-2) + ':' + ('0' + s).slice(-2);
}

function daysBetween_(a, b) {
  return Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86400000);
}

function sync_(dryRun) {
  var cutoff = Date.now() - CONFIG.lookback_hours * 3600 * 1000;
  var std = CONFIG.standard_run;
  if (std && std.enabled === false) std = null;
  var tread = CONFIG.treadmill;
  if (tread && tread.enabled === false) tread = null;
  var layout = CONFIG.sheet_layout || {};

  var candidates = smashrunGet_('/my/activities/search', {count: 20}).filter(function (run) {
    var day = run.startDateTimeLocal.slice(0, 10);
    return Date.parse(run.startDateTimeLocal) >= cutoff && day >= CONFIG.start_date;
  }).sort(function (a, b) {
    return Date.parse(a.startDateTimeLocal) - Date.parse(b.startDateTimeLocal);
  });
  console.log('%s Smashrun run(s) since %s (start_date %s, lookback %sh)', candidates.length,
              new Date(cutoff).toISOString(), CONFIG.start_date, CONFIG.lookback_hours);
  if (!candidates.length) return 0;

  var sh = openSheet_();
  var rows = readRows_(sh, layout);
  var getDetail = runDetailCache_();
  var added = 0;
  candidates.forEach(function (run) {
    var day = run.startDateTimeLocal.slice(0, 10);
    var filled = rows.filter(function (r) { return r.run_time !== '' && r.run_time != null; });
    if (filled.some(function (r) { return r.date === day; })) {
      console.log('%s already in sheet', day);
      return;
    }
    var prev = filled[filled.length - 1];
    if (prev.date && day < prev.date) {
      console.warn('%s is older than the last logged row (%s); not inserting mid-sheet', day, prev.date);
      return;
    }
    var target = prev.row + 1;
    var km = Math.round(Number(run.distance) * 100) / 100;
    var runTime = fmtDuration_(run.duration);
    var extra = {}, note = '';
    if (tread && run.isTreadmill) {
      note = ', treadmill';
      extra = tread.set_columns || {};
    } else if (std) {
      var m = matchesStandardRun_(run, getDetail, std);
      note = ', ' + (std.label || 'standard run') + '=' + m[0] + ' (' + m[1] + ')';
      if (m[0]) extra = std.set_columns || {};
    }
    console.log('%s %s: %s, %s km%s -> row %s', dryRun ? 'Would add' : 'Adding', day, runTime, km.toFixed(2), note, target);
    if (!dryRun) writeRun_(sh, layout, target, prev, daysBetween_(prev.date, day), runTime, km, extra);
    rows = rows.filter(function (r) { return r.row !== target; });
    rows.push({row: target, date: day, run_time: runTime, copy: prev.copy});
    rows.sort(function (a, b) { return a.row - b.row; });
    added++;
  });
  console.log('Done; %s run(s) %s', added, dryRun ? 'would be added' : 'added');
  return added;
}
