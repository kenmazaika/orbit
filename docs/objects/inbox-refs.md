# Inbox internal references and file preview

Contract: `evidence/architecture/ARCHITECTURE.md` §3 (D7, D8) and §5.6.
Implemented in G07 (backend + CLI); the React viewer (`FileViewer` route
`/files/:id/view`) is G08.

## Stored shape

On `orbit.inbox` / `orbit.decision` objects, `obj_objects.data_json.refs`:

```json
[{ "kind": "file", "id": "file_0123456789abcdef", "label": "View sprint report" }]
```

- `kind` ∈ `file | folder | artifact | work`.
- `id`: 1–64 chars, `^[A-Za-z0-9_:-]+$`; `file` ids start `file_`, `folder` ids
  start `fld_`; `artifact` / `work` accept the object id or external id
  (`external_id` / `slug` in the caller's workspace).
- `label`: optional; control characters stripped, whitespace collapsed, trimmed,
  bounded to 120 chars. Absent → snapshotted from the target's title/filename at
  creation so it stays displayable after the target is gone.
- `primary`: optional boolean. `true` marks the one reference that speaks for the
  item (the sprint index, the packet); the first ref claiming it wins and later
  ones are demoted. Stored only when literally `true` — any other value (including
  `"yes"` or `1`) is ignored rather than rejected, and refs without it keep the
  exact `{kind,id,label}` shape. `primary` is not part of the content hash.
- Maximum 10 refs per item; duplicate `(kind, id)` collapse to the first; the
  serialized array is capped at 4000 bytes. Only kind + id + label (+ primary when
  set) is stored — never a URL, R2 key or share link. `data_json.links` (external
  URLs) is unchanged.

## Write paths

- `POST /api/v1/inbox` accepts optional `refs`.
- `PATCH /api/v1/inbox/:id` accepts optional `refs` (full replacement; `[]`
  clears). A submitted decision keeps the existing `409 already_submitted` rule.
- Validation is workspace-scoped and happens before any row is written: an
  unknown id and another workspace's id both answer
  `422 { "error": "invalid_ref", "index": n }` — never 404. Other validation
  errors: `422 {error:'too_many_refs', max:10}`,
  `422 {error:'bad_request', detail:'refs must be an array'}`; bad JSON stays
  `400 bad_json`. Deleted targets are allowed on create (a notification may
  outlive its target).
- `refs` participates in the Inbox content hash (`content_hash`) so feedback
  stays bound to what the person actually saw.

## Read paths

`GET /api/v1/inbox` and `GET /api/v1/inbox/:id` include `item.refs` as resolved
`RefView[]` for the caller's workspace:

| field | file | folder / artifact / work |
|---|---|---|
| `kind`, `id`, `label` | stored ref | stored ref |
| `primary` | `true` only on the primary ref (absent otherwise) | same |
| `state` | `ok` `deleted` `expired` `missing` | `ok` `deleted` `missing` |
| `available` | `state === 'ok' && content_available` | `state === 'ok'` |
| `title` | filename (missing: stored label) | object title (missing: stored label) |
| `filename`, `mime`, `size`, `file_kind` | file only | — |
| `retention_class`, `expires_at`, `content_available` | file only | — |
| `route` | `/files/<id>/view?from=inbox:<item_object_id>` when available, else `null` | `/files/<id>?from=inbox:<item>` (folder), `/artifacts/<id>`, `/work/<id>` when available, else `null` |

Resolution rules:
- Foreign or unknown ids resolve to `state:'missing'`, `available:false`,
  `title` = stored label, no metadata and no route (no existence leak).
- `file`: workspace-scoped tombstone-aware lookup. `deleted_at` → `deleted`
  (metadata kept for the view, `content_available:false`). Live but temp TTL
  passed, `blob_missing_at` set, or current bytes unreadable → `expired`
  (`content_available:false`). Otherwise `ok`.
- `folder`: live folder → `ok`, `deleted_at` → `deleted`, absent → `missing`.
- `artifact` / `work`: live object → `ok`, `deleted_at` → `deleted`, absent →
  `missing`.

## Read-only preview / download

`GET|HEAD /api/v1/files/:id/content` is the read-only preview route (existing
route, now also graceful for gone files; no public or signed URLs):

- safe types are served `content-disposition: inline` with the stored mime
  (`x-content-type-options: nosniff`, `cache-control: private…`);
- `?download=1` forces `content-disposition: attachment`;
- deleted file → `404 {error:'not_found', state:'deleted', detail:'file_deleted', file_id}`;
- expired file → `410 {error:'file_expired', state:'expired', file_id, expires_at, can_reupload:true, file:{id, filename, size, mime, retention_class, expires_at}}`
  (metadata + stable id stay; re-uploading the local copy to the same id —
  `POST /files/:id/rehydrate` — makes the same ref resolve `ok` again; see
  [`local-first.md`](./local-first.md));
- every read is scoped by the caller's workspace: another workspace gets `404`.

## CLI

```bash
orbit inbox send --title "Sprint complete" --text "The report is ready." \
  --ref file:file_0123456789abcdef="View sprint report" \
  --ref folder:fld_0123456789abcdef
orbit inbox update <id> --ref artifact:posts="Read the post"   # or --clear-refs
orbit inbox show <id>            # prints each ref: kind, id, state, label, route
orbit inbox show <id> --json     # includes resolved RefView[]
```

- `--ref <kind>:<id>[=<label>]`, repeatable (max 10). The label is everything
  after the first `=`. The client checks kind/prefix/characters (usage error,
  exit 2); the server resolves existence and workspace (`invalid_ref` → exit 1).
- `--ref` alone is a valid notification for `inbox send`.
- Full agent workflow: `orbit files push` → read the file id →
  `orbit inbox send --ref file:<id>="View sprint report"` → the person taps the
  link, opens the read-only viewer and downloads it.
