#!/usr/bin/env bash
# Read-only production health checks.
# Usage: check-production.sh [api|hosting|functions|rtdb]...  (default: all)
# Env: STRICT_IPV4=1 makes the IPv4 hosting checks required; VERBOSE=1 shows
# curl details for passing checks too; CONNECT_TIMEOUT_SECONDS (8) and
# MAX_TIME_SECONDS (15) set the hosting curl timeouts.

set -u

API_URL="${API_URL:-https://api.hangvidu.com/health}"
APEX_URL="${APEX_URL:-https://hangvidu.com/}"
WWW_URL="${WWW_URL:-https://www.hangvidu.com/}"
FIREBASE_URL="${FIREBASE_URL:-https://vidu-aae11.web.app/}"
PUSH_URL="${PUSH_URL:-https://europe-west1-vidu-aae11.cloudfunctions.net/sendCallNotification}"
RTDB_URL="${RTDB_URL:-https://vidu-aae11-default-rtdb.europe-west1.firebasedatabase.app/.json?shallow=true}"
STRICT_IPV4="${STRICT_IPV4:-0}"
VERBOSE="${VERBOSE:-0}"
CONNECT_TIMEOUT_SECONDS="${CONNECT_TIMEOUT_SECONDS:-8}"
MAX_TIME_SECONDS="${MAX_TIME_SECONDS:-15}"

passed=0
warned=0
failed=0
failed_labels=""

# report <required|warning> <label> <ok:0|1> <detail>
report() {
  local severity="$1" label="$2" ok="$3" detail
  detail="$(printf '%s' "$4" | tr -s '\r\n\t ' ' ' | cut -c1-200)"
  if [ "$ok" -eq 1 ]; then
    passed=$((passed + 1))
    if [ "$VERBOSE" = "1" ]; then
      printf "PASS  %s  (%s)\n" "$label" "$detail"
    else
      printf "PASS  %s\n" "$label"
    fi
  elif [ "$severity" = "required" ]; then
    failed=$((failed + 1))
    failed_labels="${failed_labels:+$failed_labels, }$label"
    printf "FAIL  %s  (%s)\n" "$label" "$detail"
  else
    warned=$((warned + 1))
    printf "WARN  %s [warn-only]  (%s)\n" "$label" "$detail"
  fi
}

check_api() {
  local body status code
  body="$(curl -sS --max-time 10 -w '\n%{http_code}' "$API_URL" 2>&1)"
  status=$?
  code="${body##*$'\n'}"
  body="${body%$'\n'*}"
  if [ "$status" -eq 0 ] && [[ "$code" == [23]?? ]]; then
    report required "worker + D1" 1 "http=$code $body"
  else
    report required "worker + D1" 0 "http=$code curl_exit=$status $body"
  fi
}

# hosting_check <severity> <label> [curl args...] <url>
hosting_check() {
  local severity="$1" label="$2" output status
  shift 2
  output="$(
    curl --silent --show-error --location --output /dev/null \
      --connect-timeout "$CONNECT_TIMEOUT_SECONDS" --max-time "$MAX_TIME_SECONDS" \
      --write-out "http=%{http_code} remote_ip=%{remote_ip} url=%{url_effective} time_total=%{time_total}" \
      "$@" 2>&1
  )"
  status=$?
  case "$status:$output" in
    0:http=2* | 0:http=3*) report "$severity" "hosting: $label" 1 "$output" ;;
    *) report "$severity" "hosting: $label" 0 "$output curl_exit=$status" ;;
  esac
}

check_hosting() {
  local ipv4_severity=warning
  [ "$STRICT_IPV4" = "1" ] && ipv4_severity=required
  hosting_check required "Firebase default domain" "$FIREBASE_URL"
  hosting_check required "apex" "$APEX_URL"
  hosting_check required "apex IPv6" --ipv6 "$APEX_URL"
  hosting_check required "www redirect" "$WWW_URL"
  hosting_check "$ipv4_severity" "apex IPv4" --ipv4 "$APEX_URL"
  hosting_check "$ipv4_severity" "Firebase IPv4 anchor" --resolve "hangvidu.com:443:199.36.158.100" "$APEX_URL"
  hosting_check warning "Firebase IPv6 anchor" --resolve "hangvidu.com:443:[2620:0:890::100]" "$APEX_URL"
}

# An empty POST is rejected by the deployed function; 404/5xx/timeout means
# it is missing or broken.
check_functions() {
  local code
  code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 -X POST "$PUSH_URL")"
  case "$code" in
    400 | 401 | 405) report required "push function" 1 "http=$code" ;;
    *) report required "push function" 0 "http=$code, expected 400/401/405" ;;
  esac
}

# Unauthenticated reads must be refused: that proves the database answers and
# rules/App Check are enforced.
check_rtdb() {
  local body
  body="$(curl -s --max-time 10 "$RTDB_URL")"
  if printf '%s' "$body" | grep -Eq 'Permission denied|appcheck'; then
    report required "RTDB (access enforced)" 1 "$body"
  else
    report required "RTDB (access enforced)" 0 "unexpected response: ${body:-<empty>}"
  fi
}

[ "$#" -eq 0 ] && set -- api hosting functions rtdb
for section in "$@"; do
  case "$section" in
    api) check_api ;;
    hosting) check_hosting ;;
    functions) check_functions ;;
    rtdb) check_rtdb ;;
    *)
      printf "unknown check: %s (expected api, hosting, functions or rtdb)\n" "$section" >&2
      exit 2
      ;;
  esac
done

printf "\n"
if [ "$failed" -gt 0 ]; then
  printf "Result: FAILED  %d failed (%s), %d passed, %d warning(s)\n" \
    "$failed" "$failed_labels" "$passed" "$warned"
  exit 1
fi
printf "Result: OK  %d passed, %d warning(s)\n" "$passed" "$warned"
