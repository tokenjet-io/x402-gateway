#!/usr/bin/env bash
# Install a reviewed copy on the host. Never execute deployment scripts from the fetched ref.
set -euo pipefail
cd /srv/tokenjet-x402
exec 9>deploy.lock
flock -w 90 9
read -r tag sha rest
# A third word, "now", skips the wait for running payments: for a rollback when the service does not answer.
[[ $tag =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ && $sha =~ ^[0-9a-f]{40}$ && ( -z $rest || $rest == now ) ]]
git -C source.git fetch --quiet --no-tags origin "+refs/tags/$tag:refs/tags/$tag" "+refs/heads/main:refs/heads/main"
[[ $(git -C source.git rev-parse "refs/tags/$tag^{commit}") == "$sha" ]]
git -C source.git merge-base --is-ancestor "$sha" refs/heads/main
dir="releases/$sha"
if [[ ! -d $dir ]]; then
  stage=$(mktemp -d releases/incoming.XXXXXXXX)
  for file in server.ts database.ts x402.ts x402-models.ts cdp-auth.ts shared.ts; do
    git -C source.git show "$sha:$file" > "$stage/$file"
    chmod 644 "$stage/$file"
  done
  chmod 755 "$stage"
  mv "$stage" "$dir"
fi
# Payments a request is working on. Asked of the running container, which has the database address.
running_payments() {
  RELEASE_SHA=none docker compose exec -T x402 bun -e '
    const sql = new Bun.SQL(process.env.DATABASE_URL, { max: 1 });
    const now = Math.floor(Date.now() / 1000);
    const [r] = await sql`select count(*)::int as n from tokenjet.x402_payments where state in (${"verified"},${"paid"}) and created_at > ${now - 1800}`;
    console.log(r.n);
    process.exit(0);' </dev/null
}
if [[ $rest != now && -n $(RELEASE_SHA=none docker compose ps -q --status running x402) ]]; then
  for ((i = 0; ; i++)); do
    count=$(running_payments)
    [[ $count =~ ^[0-9]+$ ]]
    if [[ $count == 0 ]]; then break; fi
    if ((i == 36)); then echo "$count payments are still running. Nothing was changed." >&2; exit 1; fi
    sleep 5
  done
fi
previous=$(readlink current || true)
activate() {
  ln -sfn "$1" next && mv -Tf next current &&
    RELEASE_SHA="${1##*/}" docker compose up -d --force-recreate --wait --wait-timeout 60 x402 &&
    curl -fsS --max-time 8 http://127.0.0.1:4020/health | grep -Fq "${1##*/}" &&
    curl -fsS --max-time 15 http://127.0.0.1:4020/x402/v1/models >/dev/null
}
if ! activate "$dir"; then
  if [[ $previous =~ ^releases/[0-9a-f]{40}$ ]]; then activate "$previous"; fi
  exit 1
fi
echo "Active release $sha"
