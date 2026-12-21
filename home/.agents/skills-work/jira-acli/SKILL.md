---
name: jira-acli
description: Read and update Jira work items through Atlassian CLI (`acli`). Use when the user asks to read, inspect, summarize, triage, comment on, or update a Jira issue/work item via acli, especially keys like `FCC-114`.
---

# Jira via acli

## Quick start

```bash
# Read default fields
acli jira workitem view FCC-114 --json

# Read complete payload
acli jira workitem view FCC-114 --fields '*all' --json

# Focused read
acli jira workitem view FCC-114 --fields summary,status,assignee,reporter,priority,description,comment,attachment --json
```

## Workflow

- Start with the exact issue key the user gave; normalize to uppercase.
- Use `acli jira workitem`, not `acli jira issue`; current acli uses `workitem`.
- Prefer `--json` for machine-readable output.
- Use `--fields '*all'` when the user asks to fully read the ticket or attachments/custom fields may matter.
- If output is truncated, use the temp log path reported by the bash tool or redirect explicitly:
  ```bash
  acli jira workitem view FCC-114 --fields '*all' --json > /tmp/jira-workitem.json
  ```

## Extract readable description text

Jira descriptions are often Atlassian Document Format (ADF). Extract text from nested `content` nodes:

```bash
python3 - <<'PY'
import json, sys
p=sys.argv[1]; data=json.load(open(p)); f=data.get('fields',{})
def adf(n):
    if n is None: return ''
    if isinstance(n,list): return ''.join(adf(x) for x in n)
    if not isinstance(n,dict): return ''
    t=n.get('type'); out=[]
    if t=='heading': out.append('\n'+'#'*n.get('attrs',{}).get('level',2)+' ')
    if t=='listItem': out.append('\n- ')
    if t=='rule': out.append('\n---\n')
    if t=='hardBreak': out.append('\n')
    if 'text' in n: out.append(n['text'])
    for c in n.get('content',[]) or []: out.append(adf(c))
    if t in ('paragraph','heading'): out.append('\n')
    return ''.join(out)
print('key:', data.get('key'))
for k in ['summary','issuetype','status','priority','assignee','reporter','created','updated','duedate','labels']:
    v=f.get(k)
    if isinstance(v,dict): v=v.get('displayName') or v.get('name') or v.get('value')
    print(f'{k}: {v}')
print('\nDESCRIPTION:\n'+adf(f.get('description')))
PY /tmp/jira-workitem.json
```

## Comments and reference links

```bash
# Read comments
acli jira workitem view FCC-114 --fields summary,comment --json
acli jira workitem comment list --key FCC-114 --json

# Add a PRD/reference link comment
acli jira workitem comment create \
  --key FCC-114 \
  --body "PRD: https://example.atlassian.net/wiki/spaces/ABC/pages/123456789/Page+Title" \
  --json
```

## Transitions

```bash
acli jira workitem transition --key FCC-114 --status "<status>" --yes
```

To abandon a ticket, transition it to `Abandoned`. For any other status, use the exact name the user gives; `acli` cannot list a ticket's allowed transitions, so when the name is unknown, ask rather than guess.

Before changing Jira state or fields, confirm with the user.

## Fields acli can't edit: REST API with acli's token

`acli jira workitem edit` can't set `parent` (moving a ticket to another epic), and its `--from-json` rejects the field. Call the Jira REST API with acli's own OAuth token, which lives in the macOS keychain as gzipped JSON behind a `go-keyring-base64:` prefix:

```bash
profile=$(awk '/^current_profile:/ {print $2}' ~/.config/acli/jira_config.yaml)  # <cloud_id>:<account_id>
cloud_id=${profile%%:*}
token=$(security find-generic-password -s acli -a "jira:$profile" -w | python3 -c '
import sys, json, base64, gzip
print(json.loads(gzip.decompress(base64.b64decode(sys.stdin.read().strip().split(":", 1)[1])))["access_token"])')

curl -sS -o /dev/null -w '%{http_code}\n' -X PUT \
  "https://api.atlassian.com/ex/jira/$cloud_id/rest/api/3/issue/FCC-1383" \
  -H "Authorization: Bearer $token" -H 'Content-Type: application/json' \
  -d '{"fields":{"parent":{"key":"FCC-1474"}}}'
unset token
```

- The base URL is the OAuth gateway, `https://api.atlassian.com/ex/jira/<cloud_id>`, not the site URL.
- A successful `PUT` returns `204`. Confirm with `acli jira workitem view <key> --fields parent --json`.
- The same token works for any other REST call acli lacks. Keep it out of output and logs.
- Read the `jira:<profile>` entry, the one acli keeps current. The `oauth:<profile>` entry has the same format but acli stops refreshing it, so its token goes stale and returns `401`.
- On a `401` from the `jira:` entry, the token has expired: run `acli jira auth login`, then read it again. To attach a file, `POST` to `/rest/api/3/issue/<key>/attachments` with `-H 'X-Atlassian-Token: no-check' -F file=@<path>`; acli has no upload command. Adding a requested comment/link is low-risk, but still report exactly what was added.

## Attachments

```bash
acli jira workitem view FCC-114 --fields summary,attachment --json
```

Report filenames and URLs. Do not download attachments unless the user asks.

## Metadata to report

When summarizing a Jira work item, include: key, summary, issue type, status, priority, assignee, reporter, created/updated dates, labels, description summary, acceptance criteria, attachments, links, and subtasks if present.

## Auth and errors

- If auth fails: `acli jira auth login`
- If permission is denied, report that the current Atlassian account lacks access.
- If the key is not found, confirm project key spelling and try uppercase.
