# smashsheet

Copies recent Smashrun runs into a running-log Google Sheet. Run it by hand, or
from cron every few hours.

For each Smashrun run that started on or after `max(start_date, now - lookback_hours)`:
if no logged row (one with Run time filled in) has that date, it fills the next
blank row:

- **Date** as `=<date col><previous row>+<days>`, so a column of pre-filled
  future dates chained off the row above keeps working.
- **Run time** (`h:mm:ss`) and **distance in km**.
- Any columns listed in `copy_from_previous_row` (e.g. a shoe key).
- Any `row_formulas` (`{r}` is replaced with the row number).
- Any `set_on_add` values, fixed text written on every row the script adds
  (e.g. `{"J": "/auto-added"}` to mark them in a flags column).
- If `standard_run` is enabled and the run looks like it: its `set_columns`.

It never inserts a run older than the last logged row into the middle of the sheet.

## Setup

```sh
python3 -m venv .venv && .venv/bin/pip install -r requirements.txt
cp config.example.json config.json   # config.json is gitignored; fill it in
```

### Smashrun token

Go to https://api.smashrun.com/v1/explorer, type `client` as the client id, click
connect, and paste the access token into `smashrun.access_token`. These
user-level tokens can't be refreshed and need redoing roughly every 60 days.
When one expires, the script exits with status 2 and logs how to fix it. If you
get a registered client from Smashrun (hi@smashrun.com), fill in
`client_id` / `client_secret` / `refresh_token` and the script refreshes on its own.

Smashrun calls are rate-limited (default: one call per 5 s, at most 20 per
10 min, tracked across runs in `.smashrun_calls.json`). Smashrun's documented
limit for user tokens is 250/hour, so this stays well under it. Tune it in
`smashrun.rate_limit`.

### Google service account

1. In the [Google Cloud Console](https://console.cloud.google.com/), pick or
   create a project and enable the **Google Sheets API**
   (APIs & Services → Library → "Google Sheets API" → Enable).
2. APIs & Services → Credentials → Create credentials → **Service account**.
   Open it → Keys → Add key → JSON. Save the file as `service-account.json` in
   this directory (gitignored).
3. Copy the service account's email (`...@<project>.iam.gserviceaccount.com`)
   and **share your sheet with it as Editor**.

### Spreadsheet ID and sheet name

Open the spreadsheet in a browser. The URL looks like

```
https://docs.google.com/spreadsheets/d/1AbC...xYz/edit#gid=0
```

The **spreadsheet ID** is the long string between `/d/` and the next `/`
(`1AbC...xYz` above). Put it in `google.spreadsheet_id`.

`google.sheet_name` is the name on the **tab** at the bottom of the
spreadsheet that holds one row per run (not the spreadsheet's title). Row 1 is
treated as a header.

### Sheet layout

`sheet_layout.columns` maps `date`, `run_time` and `km` to column letters.
Columns you compute in the sheet (pace, miles, links) go in `row_formulas`, or
you can leave them out if your blank rows already have the formulas.

### Treadmill (optional)

With `treadmill.enabled` set to `true`, any run Smashrun flags as a treadmill
run gets `treadmill.set_columns` written (e.g. `{"H": "T"}`). That takes
priority over the standard-run check.

### Standard run (optional)

To tag a regular route, set `standard_run.enabled` to `true`. A run matches when:

1. its distance is between `min_km` and `max_km` (checked first, no extra API call);
2. if `start_lat`/`start_lon` are set: its first GPS point is within
   `start_radius_m` of that point and its last within `end_radius_m`;
3. its track passes within `checkpoint_radius_m` of every point in
   `checkpoints`, in any order (so the route run in reverse still counts).

Runs without GPS never match once a start point is set. On a match,
`set_columns` gets written (e.g. `{"H": "X"}`); otherwise those columns are
left blank.

Rather than typing in coordinates, learn them from a run you know was the route:

```sh
.venv/bin/python smashsheet.py --learn-standard 2026-11-18   # or a Smashrun activity id
```

This writes the start point and 10 checkpoints (change with `--checkpoints N`)
into `config.json`. It uses one or two Smashrun calls.

## Running

```sh
.venv/bin/python smashsheet.py --dry-run -v   # show what it would add
.venv/bin/python smashsheet.py                # do it
./run.sh                                      # same, appending to smashsheet.log
```

## Apps Script version (`appsscript/`)

The same sync, ported to Google Apps Script and attached to the spreadsheet
itself, so it runs on Google's servers and needs neither the Pi nor a service
account. It reads the same `config.json` (except `spreadsheet_id`: it always
uses the spreadsheet it's attached to), plus these optional keys:

- `trigger_hours`: hours of the day to run (default `[9, 14, 21]`; Google runs
  each within about 15 minutes of the hour)
- `time_zone`: time zone for those hours (default: the script's, `America/New_York`)
- `notify_email`: where failure emails go (default: the script owner)
- `standard_run.checkpoint_count`: checkpoints to learn (default 10)

### The smashsheet menu

The project adds a **smashsheet** menu to the spreadsheet:

- **Learn route from this row**: select a row that was your standard run (it
  must have GPS and be the only GPS run that day), and it saves that run's
  start point and checkpoints. Learned values are stored in the script's
  properties and override `config.json`.
- **Dry run now**: shows what a run would add, without writing.
- **Set Smashrun token…**: paste a new token from
  https://api.smashrun.com/v1/explorer. It's checked against Smashrun before
  it's saved, and it overrides `config.json`.
- **Install schedule**: (re)creates the daily triggers.

### Deploying

Needs [clasp](https://github.com/google/clasp) logged in (`clasp login`) and the
Apps Script API turned on at https://script.google.com/home/usersettings.

```sh
cd appsscript
clasp create --parentId <spreadsheet id> --title smashsheet --rootDir .   # first time only
git checkout appsscript.json   # clasp create overwrites it
./push.sh                      # regenerates Config.js from ../config.json and pushes
```

Don't add `--type sheets` to `clasp create`: with it, clasp ignores `--parentId` and
attaches the project to a brand-new spreadsheet instead. Check that `parentId` in
`.clasp.json` is your spreadsheet's ID.

`Config.js` and `.clasp.json` are gitignored: `Config.js` holds your settings
and token, and `.clasp.json` holds the script's ID.

Then, once, open the spreadsheet, choose **Extensions → Apps Script**, pick
**setup** in the function menu, and click **Run**. Google asks you to approve
the script's access; it's your own unverified script, so expect an
"unverified app" warning. `setup` installs the daily triggers and does a dry
run you can see in the execution log. Reload the spreadsheet to get the menu.

### Failures

If a scheduled run fails, the script emails you, with fix-up steps when
the Smashrun token has expired. It then rethrows the error so Google's own
trigger-failure email fires too.
