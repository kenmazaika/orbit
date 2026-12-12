# CHANGES — card t_a31bff10 (C+D): one chat for Artifacts, Explore and Guided Work; plans that skim

Branch `feat/chat-plan-quality`, commit `ee82d56` plus the scroll-placement follow-up below.
Scope: `orbit/react` only (chat / plan / work UI). No backend, no inbox, no catalog copy, no new
dependencies.

## Files

| File | Change |
|---|---|
| `react/src/chat-ui.tsx` | **new** — the Artifact chat's primitives extracted: `ChatList`, `ChatTurn` (`.bubble.me/.them`), `ChatNote`, `ChatComposer` (`.convo-input`), `ChatStatus` |
| `react/src/chat.css` | **new** — the turn/typography/composer rules moved out of `react.css`; unchanged values, so the Artifact reference does not move |
| `react/src/pages/ArtifactDetail.tsx` | uses the shared components; markup and class names preserved (rendered tests assert on `.bubble.me/.them/.failed`, `.convo-input textarea`, `.convo-input .send`) |
| `react/src/pages/Work.tsx` | Explore + Guided Work threads render through the same components; plan rewritten as a document (`PlanCard`, `planVerdict`); plan landing/scroll placement |
| `react/src/plan.css` | **new** — plan document rules (heading, status chip, goal, meta, blocked section, numbered steps, approval block, disclosures) |
| `react/src/react.css` | removed the duplicated `.wmsg*` / `.wplan*` / composer rules the shared files replaced |
| `react/src/main.tsx` | imports `chat.css` and `plan.css` |

## What changed in the chat (C)

- Agent turns are chat turns, not reading-view prose: 15.5px sans in a neutral block, left, max 97 %,
  instead of 1.02rem serif full-bleed. Person turns are lavender on the right. 8px rhythm.
- System lines (queue notices, session meta) are 12.5px sentence-case grey with a dot, not 0.58rem
  uppercase mono.
- One composer: pill field (18px radius, 16px type so iOS does not zoom), optional `+`, circular
  violet send, quiet status rail under it. Before: 12px radius, ink-black send, no rail.
- Functionality preserved: workflow picker, Explore/Guided switching, history, artifact links,
  approvals, results, retry/queue notices, stop/close, scroll-to-latest, keyboard behaviour.
- `WorkflowGuide.tsx` is a static setup document with no chat surface (out of scope); `Workflows.tsx`
  catalog copy belongs to card A and was not touched.

## What changed in the plan (D)

- A plan is a document, not one bordered card: `PLAN` kicker + one status chip
  (**Proposed / Approved / In progress / Completed / Blocked**) + revision.
- Goal as a compact heading; one meta line: `12 steps · 5 done · 1 blocked · Now: <step>`.
- A blocked section that names the blocked steps once, instead of a badge per row.
- Economical numbered steps, one line each. Detail is disclosed for the active and blocked step only,
  with `Step details` to show all and `Why this plan` for the rationale.
- Approval block appears only when approval is possible and says what it starts:
  “Approving starts this plan. **Nothing runs until you do.** First: <step>. You can redirect after
  any step, and Stop ends it.” Buttons: *Sounds good — start it* / *Change approach*.
- A plan awaiting approval now opens at the plan, not at the last line of the thread.

## Measured density (same fixture, same stack, same viewports, `evidence/ui/tools/capture.mjs`)

Scroll-container fold, not `window.innerHeight`. Viewport 1440×900 and 390×844; document height is
the viewport in both builds (fixed app shell), so the honest scroll measure is the container:
`scrollHeight` vs `clientHeight`.

**Long plan (12 steps, in progress):**

| Metric | 1440 before → after | 390 before → after |
|---|---|---|
| Plan height | 741 px → **555 px** (−25.1 %) | 940 px → **610 px** (−35.1 %) |
| Plan visible before scrolling | 93.3 % → **100 %** | 70.6 % → **100 %** |
| Steps fully in view | 11/12 → **12/12** | 8/12 → **12/12** |
| Average step height | 41.4 px → **30.4 px** (−26.6 %) | 52.7 px → **33.3 px** (−36.8 %) |
| Thread scroll height | 1088 px → **966 px** (−11.2 %) | 1351 px → **1088 px** (−19.5 %) |
| Container client height | 691 px → 666 px | 664 px → 634 px |
| Document height | 900 px → 900 px | 844 px → 844 px |
| Blocked section | absent → present (`1 blocked`, named) | absent → present |
| Next action | absent → `Now: Write the smallest fix` | absent → same |

**Short plan (4 steps, proposed — the approval case):**

| Metric | 1440 before → after | 390 before → after |
|---|---|---|
| Plan height | 408 px → 404 px (−1.0 %) | 510 px → 480 px (−5.9 %) |
| Average step height | 41.4 px → 32.2 px (−22.2 %) | 55.7 px → 36.5 px (−34.5 %) |
| Status word | none → **Proposed** | none → **Proposed** |
| "What you are approving" | absent → present and actionable | absent → present and actionable |
| Thread scroll height | 713 px → 772 px (+8.3 %) | 851 px → 887 px (+4.2 %) |

Not hidden: the short plan's thread is **taller** after (+59 px at 1440, +36 px at 390). The extra
height is the approval block that now says what approving starts, plus the status rail under the
composer (client height drops 25–30 px). That is content the person needs before they can approve;
deduct it and the remaining four steps are 22–35 % shorter.

## Evidence

`$EV/evidence/ui/` (vault sprint folder):

- `CHAT-DELTAS.md` — the deltas recorded before any code changed, plus the after numbers.
- `before/`, `after/` — matched shots at both viewports: `artifact-chat`, `explore-chat`,
  `guided-work-chat` (where the product lands), `guided-work-thread` (same fixture, scroller at top,
  so the turns are visible), `plan-short`, `plan-long`, `plan-long-full`; plus `density.json` and
  `capture-log.json` from each run.
- `tools/` — `stack.mjs` (synthetic workspace over the real object handler),
  `capture.mjs` (shots + plan measurement), `capture-thread.mjs`, `seeded.json`.

Both `before/` and `after/` runs were re-executed from clean builds for this handoff: `before` from
`fd6d0e7`, `after` from the working tree, and each reproduced its stored `density.json` exactly.

## Tests (exact commands, run in `orbit/` on this tree)

```
npm run test:objects                              # 302 pass / 0 fail
node --test tests/browser/artifact-chat.test.mjs  # 6 pass / 0 fail
node --test tests/browser/mobile-acceptance.test.mjs  # 12 pass / 0 fail
node --test tests/browser/workflow-discovery.test.mjs tests/browser/feedback-quiet.test.mjs
                                                  # 10 pass / 0 fail
npm --prefix react run build                      # built, no errors
```
