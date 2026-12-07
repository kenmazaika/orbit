# Landing-page screenshots

The public landing page shows four mobile screenshots of the product. They are
captures of the real application, not mock-ups: `scripts/landing-screens.mjs`
builds a synthetic demonstration workspace, serves the production React build
plus the real `/api/v1` object handler over the node:sqlite D1 shim, drives
headless Chrome at 390 CSS px in mobile mode, and encodes the result to WebP.

Nothing in the pipeline reaches the network, an account, or a deployment, and
no private workspace is involved.

## Refresh

```bash
# in the orbit checkout, after a change that affects the four surfaces
node scripts/landing-screens.mjs --build
node scripts/bundle-react-prod-assets.mjs   # inline react/dist into the worker bundle
```

`--build` runs `scripts/build-react-content.mjs` and the Vite build first. Drop
it to reuse the existing `react/dist`. Other flags: `--out <dir>`,
`--port <n>`, `--width`, `--height`, `--dpr`, `--png <dir>` (also write the raw
PNGs for inspection).

The script exits non-zero if a surface fails to render, and prints console
errors, horizontal overflow and page height per capture.

## What it produces

| File | Surface | Section it serves |
|---|---|---|
| `react/public/screens/feed-390.webp` | Feed, two published dispatches | “Wake up to work already done” |
| `react/public/screens/inbox-390.webp` | Inbox, one decision and one update | “Know what needs your attention” |
| `react/public/screens/work-390.webp` | Work thread: instruction, plan, reply | “Go from discovery to done” |
| `react/public/screens/artifact-390.webp` | Artifact conversation sheet: your feedback, the revision it produced | “Create things together” |
| `react/public/screens/manifest.json` | intrinsic sizes, byte counts, capture time | build/test assertions |

`manifest.json` exists so the page can set `width`/`height` on every `<img>`
(no layout shift) and so `tests/landing-copy.test.mjs` can assert the files on
disk match the dimensions the page declares.

## The story the four screens tell

One thread, in the order the page uses it:

1. the agent read three competitors' pricing pages overnight and published a
   dispatch to Feed;
2. that raises a decision in Inbox;
3. the decision is moved to Work through the real Inbox seam, and the agent
   reports a plan and its progress;
4. the brief lands as an artifact, and a revision comes back after the user's
   feedback.

The example content is illustrative and the landing page says so next to the
images.

## Adding or changing a screen

The seed is a list of dispatches, inbox items, one Work session and one
artifact inside `landing-screens.mjs`; the capture list is the `capture({...})`
calls at the bottom of the same file. All writes go through the product's own
functions (`handleObjectsApi`, `moveInboxToWork`, `applyAgentResult`,
`createRevision`, `appendMessage`), so a screenshot cannot show a control or a
status the product does not have.

Two things to keep honest:

- **Do not** post-edit a screenshot, compose a screen in HTML, or stretch a
  desktop capture. If a surface looks wrong, fix the seed or the product.
- The Work capture anchors the plan card (`.wplan`) at a fixed offset, because
  the thread auto-scrolls to the newest message. That is a scroll position a
  person could be at, not a re-composition.
