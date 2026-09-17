# What this actually costs

Rates verified 2026-09-17 against
[Cloudflare's Containers pricing page](https://developers.cloudflare.com/containers/platform/pricing/)
(last updated there 2026-08-28). Cloudflare changes these; re-check before
trusting the arithmetic below.

## The rates

Billing runs in 10ms increments while a container is awake. Memory and disk
bill on *provisioned* resources — the instance type you picked, whether or not
it does anything. CPU bills on *active* use only, a change Cloudflare made
2025-11-21.

|          | Included with Workers Paid | Beyond that            |
| -------- | -------------------------- | ---------------------- |
| Memory   | 25 GiB-hours/month         | $0.0000025 per GiB-s   |
| CPU      | 375 vCPU-minutes/month     | $0.000020 per vCPU-s   |
| Disk     | 200 GB-hours/month         | $0.00000007 per GB-s   |
| Egress   | 1 TB/month (NA & EU)       | $0.025 per GB          |

This project runs `standard-1`: ½ vCPU, 4 GiB memory, 8 GB disk.

## One hour of standard-1

Idle means a Claude session sitting at a prompt — alive, so the container stays
awake, but burning almost no CPU. Assume ~3% utilization.

| Resource | Idle hour | CPU-saturated hour |
| -------- | --------- | ------------------ |
| Memory   | $0.036    | $0.036             |
| Disk     | $0.002    | $0.002             |
| CPU      | $0.001    | $0.036             |
| **Total**| **$0.039**| **$0.074**         |

Four cents an hour to leave a session parked, seven if it is working hard.

## Worked examples

All figures assume the included allotment is already spent, so they are the
pessimistic case. Inside the allotment these are zero.

- **A 4-hour session, mostly idle** — $0.16. Memory is $0.144 of it.
- **A travel day: 5 instances, 8 hours each** — about $1.25. That is 40
  container-hours, or 160 GiB-hours of memory.
- **One instance, 8h/day, 20 days** — about $5.81 on top of the $5 plan.

## The constraint is the memory allotment, not the money

At 4 GiB provisioned, the 25 GiB-hour monthly allowance covers **6.25 hours**
of `standard-1`. Disk lasts 25 hours at 8 GB. CPU at idle would take roughly
400 hours to exhaust. So memory runs out first, by a wide margin, and every
hour after that is real money — trivial money, but no longer free.

The practical reading: a single afternoon of use leaves the free tier. The
dollars stay small enough to ignore, so size the instance for the work rather
than for the allotment. Dropping to `basic` (1 GiB) would stretch the included
time to 25 hours, but Claude Code's Node heap is too tight there once a real
repo and toolchain are in play — see the `instance_type` note in
`wrangler.jsonc`.

## What the lease is really for

Because CPU is nearly free at idle while memory is not, the bill tracks
*awake time*, not work done. A container with a live Claude session never
sleeps on its own: `onActivityExpired` keeps it alive whenever the relay
server reports a `running` session, and a process waiting at a prompt reports
exactly that.

So `sleepAfter` only ends task-style runs, where claude exits on its own. For
interactive sessions the **lease is the only thing that stops the meter** —
which is the intended design (a session has to survive being ignored on a
plane), but it means `leaseHours` is the cost dial. Pick it deliberately, and
use `/stop` when done rather than waiting it out.

## Not counted above

Worker requests, the Durable Object backing each instance, R2 storage for the
persisted `~/.claude` tarballs, and Workers Logs all bill separately. At this
scale they are rounding errors next to memory-hours, but they are not zero.
