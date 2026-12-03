#!/bin/sh
set -eu
cd "$(dirname "$0")"
test "$(id -u)" = 0
case "${1:-install}" in
  install)
    install -d -m 0755 /usr/local/lib/oneplace-booking
    while read -r source target; do
      if test -e "$target"; then cmp "$source" "$target"; fi
      install -m 0644 "$source" "$target"
    done <<'FILES'
bridge.py /usr/local/lib/oneplace-booking/schedule_bridge.py
booking-schedule-bridge.service /etc/systemd/system/booking-schedule-bridge.service
booking-schedule-bridge.socket /etc/systemd/system/booking-schedule-bridge.socket
booking-schedule-bridge.conf /etc/tmpfiles.d/booking-schedule-bridge.conf
FILES
    systemd-analyze verify /etc/systemd/system/booking-schedule-bridge.service /etc/systemd/system/booking-schedule-bridge.socket
    systemd-tmpfiles --create /etc/tmpfiles.d/booking-schedule-bridge.conf
    systemctl daemon-reload
    systemctl enable --now booking-schedule-bridge.socket
    test -S /run/oneplace-booking-private/bridge/operations.sock
    test "$(stat -c '%u:%a' /run/oneplace-booking-private/bridge/operations.sock)" = 1000:600
    ;;
  disable)
    systemctl disable --now booking-schedule-bridge.socket
    systemctl stop booking-schedule-bridge.service
    ;;
  *) exit 2 ;;
esac
