FROM postgres:17-alpine
COPY --chmod=0755 setup.sh /usr/local/bin/db-setup
USER postgres
ENTRYPOINT ["/usr/local/bin/db-setup"]
