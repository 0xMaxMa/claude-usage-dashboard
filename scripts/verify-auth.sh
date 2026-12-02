#!/usr/bin/env bash
# End-to-end check of dashboard auth against a running instance.
# Usage: DASHBOARD_PASSWORD=… scripts/verify-auth.sh [base_url]   (default http://127.0.0.1:3738)
#        (or run without the variable and type the password at the prompt; it is never printed)
# Also adds a fake account, then deletes it, and changes the password, then changes it back.
# Note: the last step trips the login rate limit, locking this IP out for ~1 minute.
set -euo pipefail

BASE="${1:-http://127.0.0.1:3738}"
PW="${DASHBOARD_PASSWORD:-}"
if [ -z "$PW" ]; then read -r -s -p "Dashboard password: " PW; echo; fi
[ -n "$PW" ] || { echo "no password given"; exit 1; }

TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
JAR="$TMP/jar"; PWFILE="$TMP/pw"
printf 'password=%s&next=/' "$PW" > "$PWFILE"   # curl reads the body from a file, so PW is not in argv
TMPPW="verify-$(od -An -N6 -tx1 /dev/urandom | tr -d ' \n')-tmp"
python3 -c 'import json,sys; print(json.dumps({"current_password": sys.argv[1], "new_password": sys.argv[2]}))' "$PW" "$TMPPW" > "$TMP/pw-change.json"
python3 -c 'import json,sys; print(json.dumps({"current_password": sys.argv[2], "new_password": sys.argv[1]}))' "$PW" "$TMPPW" > "$TMP/pw-back.json"
printf 'password=%s&next=/' "$TMPPW" > "$TMP/pw-tmp"
pass=0; fail=0

check() { # name expected actual
  if [ "$2" = "$3" ]; then echo "PASS  $1 ($3)"; pass=$((pass+1)); else echo "FAIL  $1 (want $2, got $3)"; fail=$((fail+1)); fi
}
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }

echo "== no cookie"
check "GET / redirects"              302 "$(code "$BASE/")"
check "GET / -> /login"              "/login?next=%2F" "$(curl -s -o /dev/null -w '%{redirect_url}' "$BASE/" | sed 's#^https\?://[^/]*##')"
check "GET /index.html redirects"    302 "$(code "$BASE/index.html")"
check "GET /rpg-preview redirects"   302 "$(code "$BASE/rpg-preview")"
check "GET /settings redirects"      302 "$(code "$BASE/settings")"
check "GET /settings.html redirects" 302 "$(code "$BASE/settings.html")"
for p in /api/usage /api/trend /api/accounts /api/accounts-summary /api/health /api/settings; do
  check "GET $p 401"                 401 "$(code "$BASE$p")"
done
check "POST /api/scrape 401"         401 "$(code -X POST "$BASE/api/scrape")"
check "POST account 401"             401 "$(code -X POST -H 'Content-Type: application/json' -d '{}' "$BASE/api/settings/accounts")"
check "PATCH account 401"            401 "$(code -X PATCH -H 'Content-Type: application/json' -d '{"enabled":false}' "$BASE/api/settings/accounts/account1")"
check "DELETE account 401"           401 "$(code -X DELETE "$BASE/api/settings/accounts/account1")"
check "GPT device start 401"         401 "$(code -X POST "$BASE/api/settings/gpt/device/start")"
check "change password 401"          401 "$(code -X POST -H 'Content-Type: application/json' --data-binary "@$TMP/pw-change.json" "$BASE/api/settings/password")"
check "GET /login 200"               200 "$(code "$BASE/login")"

echo "== wrong password"
check "wrong password 401"           401 "$(code -X POST --data-urlencode 'password=definitely-wrong' "$BASE/login")"
check "no Set-Cookie on failure"     0 "$(curl -s -D - -o /dev/null -X POST --data-urlencode 'password=nope' "$BASE/login" | grep -ci '^set-cookie' || true)"

echo "== correct password"
HDRS="$(curl -s -D - -o /dev/null -c "$JAR" -X POST --data-binary "@$PWFILE" -H 'Content-Type: application/x-www-form-urlencoded' "$BASE/login")"
check "login 303"                    303 "$(printf '%s' "$HDRS" | head -1 | awk '{print $2}')"
SC="$(printf '%s' "$HDRS" | grep -i '^set-cookie: cud_session=' || true)"
check "cookie HttpOnly"              1 "$(printf '%s' "$SC" | grep -ci 'httponly' || true)"
check "cookie SameSite=Lax"          1 "$(printf '%s' "$SC" | grep -ci 'samesite=lax' || true)"
check "cookie Path=/"                1 "$(printf '%s' "$SC" | grep -ci 'path=/' || true)"
check "cookie Max-Age 30d"           1 "$(printf '%s' "$SC" | grep -ci 'max-age=2592000' || true)"
check "no Secure on plain http"      0 "$(printf '%s' "$SC" | grep -ci 'secure' || true)"
SC_HTTPS="$(curl -s -D - -o /dev/null -X POST --data-binary "@$PWFILE" -H 'Content-Type: application/x-www-form-urlencoded' -H 'X-Forwarded-Proto: https' "$BASE/login" | grep -i '^set-cookie: cud_session=' || true)"
check "Secure behind https proxy"    1 "$(printf '%s' "$SC_HTTPS" | grep -ci 'secure' || true)"

check "GET / 200"                    200 "$(code -b "$JAR" "$BASE/")"
check "GET /settings 200"            200 "$(code -b "$JAR" "$BASE/settings")"
for p in /api/usage /api/trend /api/accounts /api/accounts-summary /api/health /api/settings; do
  check "GET $p 200"                 200 "$(code -b "$JAR" "$BASE$p")"
done
check "usage data ok"                true "$(curl -s -b "$JAR" "$BASE/api/usage" | python3 -c 'import json,sys; print(str(json.load(sys.stdin)["ok"]).lower())')"
check "settings never returns credentials" 0 "$(curl -s -b "$JAR" "$BASE/api/settings" | grep -c '"credential"\|sk-ant-sid02-[A-Za-z0-9_-]\{20\}' || true)"

echo "== fake account: add, then delete"
FAKE='{"name":"verify-fake","provider":"claude","credential":{"session_key":"sk-ant-sid02-FAKEFAKEFAKEFAKEFAKEFAKEFAKE","org_id":"00000000-0000-0000-0000-000000000000"}}'
check "bad credential 400"           400 "$(code -b "$JAR" -X POST -H 'Content-Type: application/json' -d '{"name":"x","provider":"claude","credential":{"session_key":"nope"}}' "$BASE/api/settings/accounts")"
ADD="$(curl -s -b "$JAR" -X POST -H 'Content-Type: application/json' -d "$FAKE" "$BASE/api/settings/accounts")"
FID="$(printf '%s' "$ADD" | python3 -c 'import json,sys; print(json.load(sys.stdin)["account"]["id"])')"
check "fake account created"         verify-fake "$(printf '%s' "$ADD" | python3 -c 'import json,sys; print(json.load(sys.stdin)["account"]["name"])')"
check "fake account test fails"      false "$(printf '%s' "$ADD" | python3 -c 'import json,sys; print(str(json.load(sys.stdin)["test"]["ok"]).lower())')"
check "hint is masked"               "sk-ant-sid…FAKE" "$(printf '%s' "$ADD" | python3 -c 'import json,sys; print(json.load(sys.stdin)["account"]["credential_hint"])')"
check "rename 200"                   200 "$(code -b "$JAR" -X PATCH -H 'Content-Type: application/json' -d '{"name":"verify-fake-2","enabled":false}' "$BASE/api/settings/accounts/$FID")"
check "disabled account hidden"      0 "$(curl -s -b "$JAR" "$BASE/api/accounts" | grep -c "$FID" || true)"
check "delete 200"                   200 "$(code -b "$JAR" -X DELETE "$BASE/api/settings/accounts/$FID")"
check "delete again 404"             404 "$(code -b "$JAR" -X DELETE "$BASE/api/settings/accounts/$FID")"

echo "== change password, then change it back"
check "wrong current pw 403"         403 "$(code -b "$JAR" -X POST -H 'Content-Type: application/json' -d '{"current_password":"wrong","new_password":"whatever-123456"}' "$BASE/api/settings/password")"
OTHER="$TMP/other"; curl -s -o /dev/null -c "$OTHER" -X POST --data-binary "@$PWFILE" -H 'Content-Type: application/x-www-form-urlencoded' "$BASE/login"
check "change pw 200"                200 "$(code -b "$JAR" -c "$JAR" -X POST -H 'Content-Type: application/json' --data-binary "@$TMP/pw-change.json" "$BASE/api/settings/password")"
check "other session logged out"     401 "$(code -b "$OTHER" "$BASE/api/usage")"
check "changer still logged in"      200 "$(code -b "$JAR" "$BASE/api/usage")"
check "old pw rejected"              401 "$(code -X POST --data-binary "@$PWFILE" -H 'Content-Type: application/x-www-form-urlencoded' "$BASE/login")"
check "new pw accepted"              303 "$(code -X POST --data-binary "@$TMP/pw-tmp" -H 'Content-Type: application/x-www-form-urlencoded' "$BASE/login")"
check "change back 200"              200 "$(code -b "$JAR" -c "$JAR" -X POST -H 'Content-Type: application/json' --data-binary "@$TMP/pw-back.json" "$BASE/api/settings/password")"
check "original pw works again"      303 "$(code -X POST --data-binary "@$PWFILE" -H 'Content-Type: application/x-www-form-urlencoded' "$BASE/login")"

echo "== tampered cookie"
TOKEN="$(awk '$6=="cud_session"{print $7}' "$JAR")"
EXP="${TOKEN%%.*}"; SIG="${TOKEN#*.}"
FLIP="${SIG:0:${#SIG}-1}$([ "${SIG: -1}" = A ] && echo B || echo A)"
check "flipped signature 401"        401 "$(code -H "Cookie: cud_session=$EXP.$FLIP" "$BASE/api/usage")"
check "extended expiry 401"          401 "$(code -H "Cookie: cud_session=$((EXP+86400000)).$SIG" "$BASE/api/usage")"
check "garbage cookie redirects"     302 "$(code -H 'Cookie: cud_session=garbage' "$BASE/")"

echo "== logout"
LO="$(curl -s -D - -o /dev/null -b "$JAR" -c "$JAR" -X POST "$BASE/logout")"
check "logout 303 -> /login"         1 "$(printf '%s' "$LO" | grep -ci '^location: /login' || true)"
check "logout clears cookie"         1 "$(printf '%s' "$LO" | grep -i '^set-cookie: cud_session=;' | grep -ci 'expires=thu, 01 jan 1970' || true)"
check "API 401 after logout (jar)"   401 "$(code -b "$JAR" "$BASE/api/usage")"

echo "== rate limit"
for i in 1 2 3 4 5; do code -X POST --data-urlencode "password=wrong-$i" "$BASE/login" >/dev/null; done
check "6th attempt 429"              429 "$(code -X POST --data-urlencode 'password=wrong-6' "$BASE/login")"
check "correct pw also 429 while locked" 429 "$(code -X POST --data-binary "@$PWFILE" -H 'Content-Type: application/x-www-form-urlencoded' "$BASE/login")"
check "Retry-After header"           1 "$(curl -s -D - -o /dev/null -X POST --data-urlencode 'password=x' "$BASE/login" | grep -ci '^retry-after:' || true)"

echo
echo "passed=$pass failed=$fail"
[ "$fail" -eq 0 ]
