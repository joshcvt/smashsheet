#!/bin/sh
# Regenerate Config.js from ../config.json and push everything to Apps Script.
set -e
cd "$(dirname "$0")"
node gen-config.js
clasp push --force
