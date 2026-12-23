#!/bin/sh
# Puts a newer release of the daemon in the place of the one running and starts it, or puts the old
# one back when the new one does not come up:
#
#   replace.sh <installed folder> <new package> <release> <pid> <service|foreground> [arguments]
#
# The folder keeps its path, so ~/.local/bin/kettu and the service go on as the owner set them up.
# The service manager starts the daemon again once it has stopped; one in the foreground is started
# here with its arguments, unless whatever started it does so first. The release replaced stays
# beside the new one as <installed folder>.previous.
set -eu

target=$1
package=$2
release=$3
pid=$4
mode=$5
shift 5

previous=$target.previous
staging=$(dirname "$package")

# The unit's service manager: the user's, or the system's for a service of root's.
unit=kettu.service
if [ "$mode" = service ] && [ "$(uname -s)" = Linux ]; then
  export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
  systemd=user
  units=$XDG_RUNTIME_DIR/systemd/user
  if ! systemctl --user --quiet is-active "$unit" 2>/dev/null; then
    systemd=system
    units=/run/systemd/system
  fi
else
  systemd=
fi

say() { printf '%s\n' "$*"; }

# "RetainCode daemon 2026.12.24 is running ..." is the first line of a daemon that is up.
running() {
  case $("$target/bin/kettu" status 2>/dev/null | sed -n 1p) in
    *" daemon $release is running"*) return 0 ;;
    *) return 1 ;;
  esac
}
up() {
  case $("$target/bin/kettu" status 2>/dev/null | sed -n 1p) in
    *' is running'*) return 0 ;;
    *) return 1 ;;
  esac
}
wait_for() {
  tries=$2
  while [ "$tries" -gt 0 ]; do
    if "$1"; then return 0; fi
    tries=$((tries - 1))
    sleep 1
  done
  return 1
}
stop() {
  kill -TERM "$1" 2>/dev/null || return 0
  tries=60
  while kill -0 "$1" 2>/dev/null; do
    if [ "$tries" -le 0 ]; then
      kill -KILL "$1" 2>/dev/null || true
      sleep 1
      return 0
    fi
    tries=$((tries - 1))
    sleep 1
  done
}
start() {
  if [ "$mode" = foreground ] && ! wait_for up 4; then
    "$target/bin/kettu" "$@" < /dev/null &
  fi
}

"$package/bin/kettu" --version > /dev/null || {
  say 'This computer cannot run the new daemon; nothing was changed'
  exit 1
}
# What someone started from here and left running is in the service's group, which a stop would end
# with it. For this one stop only the daemon is, which ends what it runs itself.
if [ -n "$systemd" ]; then
  keep=$units/$unit.d/kettu-update.conf
  release_children() {
    rm -f "$keep"
    rmdir "$units/$unit.d" 2>/dev/null || true
    systemctl "--$systemd" daemon-reload || true
  }
  trap release_children EXIT
  mkdir -p "$units/$unit.d" && printf '[Service]\nKillMode=process\n' > "$keep" || true
  systemctl "--$systemd" daemon-reload || true
  if [ "$(systemctl "--$systemd" show -p KillMode --value "$unit")" != process ]; then
    say 'The service could not be told to leave other programs running; nothing was changed'
    exit 1
  fi
fi

rm -rf "$previous"
mv "$target" "$previous"
if ! mv "$package" "$target"; then
  mv "$previous" "$target"
  say 'Could not move the new daemon into place; nothing was changed'
  exit 1
fi
rm -rf "$staging"

say "Stopping the daemon (pid $pid)"
stop "$pid"
start "$@"
if wait_for running 45; then
  say "The daemon $release is running"
  exit 0
fi

say "The daemon $release did not start; putting the previous one back"
# So the daemon does not try this release again by itself.
: > "$(dirname "$target")/.failed-$release"
broken=$("$target/bin/kettu" status 2>/dev/null | sed -n '1s/.*(pid \([0-9]*\)).*/\1/p')
mv "$target" "$target.failed"
mv "$previous" "$target"
if [ -n "$broken" ]; then stop "$broken"; fi
rm -rf "$target.failed"
if [ "$mode" = service ]; then
  # A service that failed several times in a row is not started again by itself.
  case $(uname -s) in
    Linux) systemctl "--$systemd" restart "$unit" || true ;;
    Darwin) launchctl kickstart -k "gui/$(id -u)/sh.kettu.daemon" || true ;;
  esac
fi
start "$@"
exit 1
