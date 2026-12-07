# Screenshots

Every product screenshot ships from one pipeline: `scripts/marketing-screens.mjs`.
It renders the real React build against a synthetic demonstration workspace and
writes two canonical sets:

- **Marketing** — the four mobile screens the public landing page uses, as
  optimised WebP with intrinsic sizes in `react/public/screens/`.
- **Evidence** — the in-product states the report cites (workflow library and
  detail, setup authorization, create-a-workflow guide, no-agent states), in
  `docs/screenshots/`.

There are no mock-ups, HTML recreations, AI-generated screens, desktop captures
stretched into a phone frame, or private workspace data anywhere in either set.

## Regenerate

From a clean checkout of the `orbit` core repo:

```bash
npm install                                   # puppeteer-core + sharp
npm run screens                               # builds react, captures, encodes
node scripts/bundle-react-prod-assets.mjs     # inline react/dist into the worker bundle
```

`npm run screens` is `node scripts/marketing-screens.mjs --build`. If
`react/dist` is already built, `node scripts/marketing-screens.mjs` re-captures
without rebuilding.

Useful flags (all optional):

| Flag | Default | Meaning |
|---|---|---|
| `--build` | off | run `build-react-content.mjs` and the Vite build first |
| `--out <dir>` | `react/public/screens` | marketing WebP + manifest |
| `--evidence <dir>` | `docs/screenshots` | evidence WebP + manifest |
| `--port <n>` | `4402` | first local stack (the agentless stack uses `n+1`) |
| `--width` / `--height` | `390` / `760` | CSS viewport |
| `--dpr` | `2` | device pixel ratio (output is 780×1520 px) |
| `--png <dir>` | off | also keep the raw PNGs (debugging only, not committed) |
| `--only name[,name…]` | all | capture a subset by shot name |

The script prints one JSON summary (per-shot bytes, page height, horizontal
overflow, console errors) and exits non-zero if any surface overflows the
viewport.

## Viewport

- **390 × 760 CSS px**, device pixel ratio **2**, mobile mode with touch.
- Timezone emulated as `America/Los_Angeles`; reduced motion enabled; webfonts
  awaited before the shutter.
- Bottom navigation is the product's real persistent nav (Feed, Inbox,
  Artifacts, Work); no browser chrome and no phone frame is added.

## The workspace seed

`ws_orbit_demo` (`orbit-demo`, "Orbit demo") is a synthetic workspace built
inside the script, in memory. Nothing is written to a real workspace and no
network request leaves the machine.

Seeding goes through product code, not fixture rows handed to React:

- dispatches and inbox items via the real `/api/v1` object handler;
- the Work session via `moveInboxToWork` and `applyAgentResult`;
- the artifact via `createObject` / `createRevision` / `appendMessage`;
- the agent's skill catalog via `syncWorkflows` (the bridge's own sync);
- workflow installations via `POST /workflow-installations` and
  `POST /workflow-installations/:id/verify` with a paired agent credential;
- readiness via `POST /connections/readiness`.

The seed is one ordinary thread: the agent read three competitors' pricing
overnight, published a dispatch to Feed, raised a decision in Inbox, the
decision moved to Work, and the brief came back as a revised artifact. The
workflow seed is one active, one diverged, one paused, and one
available-but-uninstalled definition — the four states the state machine
actually derives.

Timestamps are anchored to the run's start (`SEED_NOW`), so relative labels
("5 hr ago") are stable between runs. The two manifests deliberately carry no
wall-clock fields, and dynamic ids are recorded as route templates
(`/work/:workId`), so a second run writes byte-identical files.

## Canonical set

Marketing (used by the landing page; `react/public/screens/manifest.json`):

| File | Screen |
|---|---|
| `react/public/screens/feed-390.webp` | Feed: two published dispatches, editorial reading layout |
| `react/public/screens/inbox-390.webp` | Inbox: one decision with Move to Work, one overnight update |
| `react/public/screens/work-390.webp` | Work: instruction, plan with progress, agent reply |
| `react/public/screens/artifact-390.webp` | Artifact chat: the feedback, the revision it produced, the follow-up |

Evidence (report; `docs/screenshots/manifest.json`):

| File | Screen |
|---|---|
| `docs/screenshots/workflows-library-390.webp` | Workflow library with three set-up workflows (active, needs attention, paused) |
| `docs/screenshots/workflow-detail-active-390.webp` | Personal Strategist detail: what it does, when it runs, where results go, what you get |
| `docs/screenshots/workflow-detail-available-390.webp` | Curiosity Loop detail: installed on the agent, not set up in Orbit |
| `docs/screenshots/workflow-setup-confirm-390.webp` | Setup step 4: "Confirm the schedule", authorization unchecked, Set up disabled |
| `docs/screenshots/workflow-create-guide-390.webp` | Create-a-workflow guide reached from the purple CTA |
| `docs/screenshots/workflows-library-no-agent-390.webp` | Same library in an agentless workspace: honest empty state |
| `docs/screenshots/workflow-detail-no-agent-390.webp` | Detail page in an agentless workspace: observed readiness unavailable |

Each manifest records `src`, `route`, CSS and pixel dimensions, encoded bytes,
DPR and a SHA-256 of the captured pixels. The landing page sets `width`/`height`
from the manifest, so the images reserve their space and cause no layout shift;
they are lazy-loaded below the fold.

The four marketing screens tell one story, in the order the page uses them:
the agent's overnight dispatch lands in Feed, raises a decision in Inbox, the
decision moves to Work with a plan and progress, and the brief returns as an
artifact revised after your feedback. The landing page labels the example
content as illustrative.

## Adding or changing a shot

1. Add or adjust the seed in the relevant section of `scripts/marketing-screens.mjs`
   (`DISPATCHES`, `INBOX`, `seedArtifact`, `seedWorkflows`, `seedAgentless`).
   Use a product function or a real `/api/v1` route — never insert UI-shaped
   rows and never mock a response.
2. Add one `shot(stack, {...})` call next to the existing ones:
   ```js
   await shot(main, {
     name: 'workflow-manage',            // file name: workflow-manage-390.webp
     surface: 'evidence',                // or 'marketing' for the public page
     route: '/workflows/manage/:id',     // stable template for the manifest
     path: `/workflows/manage/${id}`,
     waitFor: '.wf-wrap',                // a selector from the real component
     prepare: async (page) => { /* real interaction, if any */ },
     scroll: 'top',                      // or 'bottom'
     anchor: '.wf-panel',                // optional element to position
     anchorOffset: 92,
   });
   ```
3. Regenerate, then check the summary: `overflowX` must be `false` and `errors`
   empty for the new shot. Look at the image. If the layout is wrong, fix the
   product or the seed — do not post-edit the image.
4. Commit the new image and both manifests (the manifest files always change
   together with the set).

Rules worth keeping:

- **No fabricated UI.** If a state cannot be reached through the product, it
  does not belong in a screenshot.
- **No private data.** Only the synthetic workspace content in this script.
- **One canonical set.** Do not start a second screenshot script or a parallel
  output directory; extend this one and delete the superseded files.
- **No leftovers.** The script uses an explicit temporary Chrome profile and
  removes it in its `finally` block. Stop any preview servers you start
  separately.

## Determinism check

```bash
node scripts/marketing-screens.mjs && \
  sha256sum react/public/screens/* docs/screenshots/* > /tmp/screens-1
node scripts/marketing-screens.mjs && \
  sha256sum react/public/screens/* docs/screenshots/* > /tmp/screens-2
diff /tmp/screens-1 /tmp/screens-2 && echo identical
```

Two consecutive runs produce identical bytes for all eleven images and both
manifests.
