#!/usr/bin/env bash
# again.sh <command...> : runs a command that fetches something from outside. When its last lines tell of an outage of the network or of
# a server, it is run again, up to six times with growing pauses, about three minutes in all. Any other error ends it at once.
set -uo pipefail
[[ $# -gt 0 ]] || { echo "again.sh <command...>" >&2; exit 2; }
outage='bad gateway|service unavailable|gateway time-?out|internal server error|too ?many ?requests'
outage+='|(status|error|code|http/[0-9.]+|response)[^0-9]{0,40}(408|429|50[0234]|52[0-9])([^0-9]|$)|(^|[^a-z0-9])E(408|429|50[0234]|52[0-9])([^0-9]|$)'
outage+='|timed ?out|time-?out|connection (reset|refused|closed)|broken pipe|unexpected eof|socket hang up|network is unreachable|network error'
outage+='|temporary failure|could not resolve|no such host|EAI_AGAIN|ENOTFOUND|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE'
outage+='|no route to host|ENETUNREACH|EHOSTUNREACH|context deadline exceeded|: EOF$|fetch failed|unable to connect'
outage+='|curl: \((5|6|7|16|18|28|35|52|55|56|92)\)|failed to download|download failed'
outage+='|e: failed to fetch|unable to fetch some archives|some index files failed to download|hash sum mismatch|file has unexpected size'
log=$(mktemp) || exit 1
trap 'rm -f "$log"' EXIT
for pause in 5 10 20 40 60 0; do
  "$@" 2>&1 | tee "$log"
  status=${PIPESTATUS[0]}
  [[ $status != 0 ]] || exit 0
  grep -Eiq "$outage" < <(tail -n 60 "$log") || exit "$status"
  [[ $pause != 0 ]] || break
  echo "Not reached: $1 ${2:-}. Trying again in $pause s." >&2
  sleep "$pause"
done
echo "Not reached after 6 tries: $*" >&2
exit "$status"
