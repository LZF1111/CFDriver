#!/bin/sh
printf 'call\n' >> /tmp/tool-trace
exec /opt/tools/driver-original "$@"
