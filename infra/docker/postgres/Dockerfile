FROM postgres:17-bookworm

# Install pgBackRest for local WAL archiving, base backups, encryption, and restore drills.
# Note: Local volume storage does NOT provide production-grade immutable WORM backups.
# See docs/backup/BACKUP_AND_DISASTER_RECOVERY.md for cloud Object Lock requirements.
RUN apt-get update \
    && apt-get install -y --no-install-recommends pgbackrest openssl \
    && rm -rf /var/lib/apt/lists/*

RUN mkdir -p /var/lib/pgbackrest /var/log/pgbackrest /var/spool/pgbackrest /etc/pgbackrest \
    && chown -R postgres:postgres /var/lib/pgbackrest /var/log/pgbackrest /var/spool/pgbackrest /etc/pgbackrest \
    && chmod 750 /var/lib/pgbackrest

COPY pgbackrest.conf /etc/pgbackrest/pgbackrest.conf
RUN chown postgres:postgres /etc/pgbackrest/pgbackrest.conf && chmod 640 /etc/pgbackrest/pgbackrest.conf
