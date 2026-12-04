# Deploy to netcup

The provider gateway, the simple adapter and the lab agent MCP server run on netcup in Coolify (project `probono`):

| Coolify service | Containers | Address |
| --- | --- | --- |
| `probono-gateway` | `provider-gateway`, `simple-adapter` | https://api.fluffyliberta.com (the adapter is not reachable from outside) |
| `probono-agent-mcp` | `agent-mcp` | https://api.fluffyliberta.com/mcp |

The compose of each service is in this folder: [`coolify-probono-gateway.yml`](./coolify-probono-gateway.yml), [`coolify-probono-agent-mcp.yml`](./coolify-probono-agent-mcp.yml). Secrets and settings are Coolify variables of the service, prices are in `/var/lib/probono/prices.json` on the host.

## How a deploy runs

[`.github/workflows/deploy.yml`](../../.github/workflows/deploy.yml):

1. **When.** A push to `main` deploys the components whose folders changed (`backend/simple-adapter`, `backend/provider-gateway`, `spikes/agent-mcp`); Markdown and the Claude Code plugin (`spikes/agent-mcp/plugin`) do not count. Any branch can be deployed by hand: Actions → deploy → Run workflow, pick the branch and the component. GitHub shows that button only once the workflow is on `main`.
2. **Build.** For each component: `go vet` and `go test` (Go) or `npm run typecheck` (MCP server), then `docker build` and a push to `ghcr.io/zelenevn/probono-<component>:<commit>`.
3. **Deploy.** The workflow connects to `root@159.195.131.195` with the `NETCUP_DEPLOY_KEY` secret and the pinned host key, sends `<commit> <component>...` and passes the job's GitHub token on stdin. netcup runs [`probono-deploy`](./probono-deploy) for that key only: it pulls the images with the token (not stored), puts them into the Coolify compose through the Coolify API, restarts each touched service once and waits until the new containers run. The job fails if they do not.

One deploy runs at a time. Restarting `probono-gateway` restarts both of its containers, so the gateway is down for a few seconds.

## One-time setup

**On netcup (done).** `probono-deploy` is installed as `/usr/local/bin/probono-deploy`; it calls the Coolify API through `/root/bin/coolify-api`, which reads `/root/.coolify-token`. After changing the script here, install it again:

```sh
ssh netcup 'install -m 755 /dev/stdin /usr/local/bin/probono-deploy' < deploy/netcup/probono-deploy
```

**Deploy key (repository owner).** Only the owner of `zelenevn/probono` can add secrets:

```sh
ssh-keygen -t ed25519 -N '' -C probono-deploy -f probono-deploy
gh secret set NETCUP_DEPLOY_KEY -R zelenevn/probono < probono-deploy
cat probono-deploy.pub     # send this line to whoever adds it on netcup
rm probono-deploy probono-deploy.pub
```

**Public key on netcup.** Append the line to `/root/.ssh/authorized_keys` with the forced command in front:

```
restrict,command="/usr/local/bin/probono-deploy" ssh-ed25519 AAAA... probono-deploy
```

With `restrict` and `command=` the key cannot open a shell, forward ports or run anything but `probono-deploy`, and the script accepts only a commit ID and the three component names.
