The rsyslog cap (ADR-096 §7) is an edit to the distribution's own file, not a
file of ours, so it is described rather than shipped. In /etc/logrotate.d/rsyslog,
in the block that lists /var/log/syslog, change `weekly` to `daily` and add
`maxsize 500M`; then `logrotate -d /etc/logrotate.d/rsyslog` must print no error.
