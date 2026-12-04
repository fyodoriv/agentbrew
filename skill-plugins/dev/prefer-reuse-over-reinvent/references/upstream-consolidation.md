# Research how to retire or shrink a repository

Use this workflow when the owner wants to lower maintenance by adopting an
active open-source project or keeping a thin mediator over upstreams. Agree on
the maintenance outcome and preserve the workflows people actually use.

## Establish the replacement contract

- Read the current revision, user docs, behavior tests, release surfaces, and
  active work. Use telemetry, issue history, and release history when available.
  Record the evidence behind the workload and mark owner-time estimates.
- Write a short list of user journeys. For each one, record the input, expected
  outcome, and failure behavior. Mark which gaps rule out a migration.
  Include storage ownership, compatibility, data export, and any consistency
  guarantees that affect users.
- Record what can be retired, what can move upstream, and what might be unique.
  Set a measurable adoption gate and an abort threshold before running a pilot.

## Shortlist one to five candidates

Search by workflow and failure mode, plus the project's dependency registry and
prior art. Rank by fit, then project health and popularity. Record dated stars
or installs, release cadence, maintainer activity, license, distribution,
supported versions, and the stable API or CLI. A popular client may still need
a hosted or proprietary service. Say who operates that service.

Use upstream source, versioned docs, release metadata, and current issue and PR
state. In a matrix, label each important behavior **verified**, **documented**,
**requires adaptation**, **missing**, or **unknown**. A passing command against
a released version supports verified. A claim on the default branch does not
prove the feature exists in the installed release.

Run a pinned, isolated fixture against the top candidates. Include the smallest
negative case that could reverse the recommendation, such as a failed dependency
lookup, interrupted write, or two workers racing. Keep customer data and live
credentials out of the fixture. If the owner requests Orca or a model, use the
available runner's documented launch and model options. Record a successful
receipt and actual output. Use independent review when available and authorized.

## Decide what to adopt

Compare direct adoption, one thin mediator design, and maintaining the current
repo. Make every important behavior traceable to one upstream or one explicit
remaining responsibility. Prefer an upstream stable interface over copied
implementation. Name the ownership of each store, data translation, process,
and test. A thin mediator keeps compatibility and policy. It delegates storage,
sync, locking, and scheduling wherever an upstream already provides them.

Estimate one-time migration work and recurring owner work for each option.
Count release fixes, dependency PRs, compatibility changes, on-call recovery,
docs, and support. Use a range, name the assumed event frequency, and show what
would overturn the recommendation. Never use a high aggregate score to waive
a missing correctness guarantee.

Give a reversible rollout. Export and reconcile identifiers and active state
before a one-writer cutover. Exercise rollback with a fixture, including how to
capture changes accepted after cutover. Keep the current source authoritative
until the gate passes. Give retirement criteria for old packages or code paths.

## Make updates a scheduled workflow

Name the exact package, binary, image, or Git pin the updater will manage. Use
the repo's existing updater when it can monitor that type. Otherwise choose a
maintained updater with a supported package manager or data source. Pin released
versions and lock or verify the artifacts.

Specify cadence, time zone, who runs the updater, the version policy, and what
happens when a release fails. Separate update discovery from promotion. Test
the proposed pin with a fresh install, the retained user journeys, and the
negative cases that protect the boundary. Keep the known-good version when
checks fail. Allow automatic merge only for the agreed update class with passing
required checks. Define review for breaking updates and rollback if a merged
update regresses.

Validate the updater config and exercise an old-to-new change plus a rejection.
Use a dry run in an isolated checkout when available. Distinguish a local dry
run from proof that the hosted schedule has run. Deploy or merge only with the
authorization that applies to the target repo.

## Pick the contribution

Check contribution rules, maintainer direction, and overlapping open or merged
issues and PRs. Find the smallest upstream change that removes a reason to keep
local code. Prefer a reproducible failing case, a narrow patch, and a docs or test
fixture. Name where it belongs, its acceptance case, and why maintainers and
users benefit. Recommend supporting an active PR when it already owns the gap.
Offer a next step that lets the user practice design and review. Keep posting
or opening a PR subject to the applicable authorization.

## Deliver

Start with the recommendation and your confidence. Include the candidate matrix,
test evidence, estimated owner work, rollout and rollback, scheduled update
config or recipe, and one concrete contribution. Keep an artifact updated with
the plan and findings when requested. Separate tested facts, estimates, and
choices that depend on an upstream maintainer or a live deployment.
