# shellcheck shell=bash
# To be sourced. Fetches an image named with its digest; a registry can refuse for a moment, so it asks up to four times.
pull_image() {
  local image=$1 pause
  for pause in 5 10 20 0; do
    docker pull --quiet "$image" && return
    [[ $pause != 0 ]] || break
    echo "$image was not fetched, trying again in $pause s" >&2
    sleep "$pause"
  done
  echo "$image could not be fetched after 4 tries" >&2
  return 1
}
