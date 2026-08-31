# orbit

<h2 align="center">Hackable always-on robots.</h2>

<p align="center">
  <a href="https://raw.githubusercontent.com/seeknull/orbit/main/docs/media/dock-hero.mp4">
    <img src="https://raw.githubusercontent.com/seeknull/orbit/main/docs/media/dock-hero.gif" width="560" alt="the desk companion">
  </a>
</p>

<p align="center">👁 sees &nbsp;·&nbsp; 👂 hears &nbsp;·&nbsp; 🗣 talks &nbsp;·&nbsp; 🤖 moves &nbsp;·&nbsp; 🌱 grows</p>

An experiment: put an always-on system in your space — seeing, hearing,
moving, talking — and find out what it unlocks. Its purpose isn't fixed; it
learns one, or you teach it.

A hackable platform. It connects vision, audio, and language models — all
swappable — to physical bodies you build and extend yourself. Each part you
add exposes more capability, and widens the surface area of what's possible.

Today a desk companion: a phone and two servos. Tomorrow wheels, then wings,
then a wearable. As the AI space evolves, you evolve your system alongside it
and see what opens up.

And as it spends time with you in your space, it grows a personality of its
own, and — hopefully — a relationship with you.

## How it works

One brain, many bodies — every device streams what it senses into one shared
perception layer, agents reason over it and act back out, and the robot senses
its own actions. A closed loop.

<p align="center">
  <img src="https://raw.githubusercontent.com/seeknull/orbit/main/docs/media/architecture-diagram.gif" width="900" alt="orbit architecture — bodies stream into perception, agents act on it drawing on a persistent self, actions loop back">
</p>

## Layout

| Folder | What |
|---|---|
| [`docs/`](docs/) | Plan + TODO — read these first |
| [`bot-desk-d1/`](bot-desk-d1/) | Stationary desk companion (phone + servo body). Active — the part under development. |
| [`bot-rover-r1/`](bot-rover-r1/) | Sensory rover (camera + mic node streaming into the brain). POC — no wheels yet. |
| [`brain/`](brain/) | The one central Brain (agent sessions, perception, body motion, browser console). Active. |

## Start here

1. [`docs/PLAN.md`](docs/PLAN.md) — overall architecture and design
2. [`docs/TODO.md`](docs/TODO.md) — what's done and what's next

---

Part of [seek:null](https://seeknull.com) — things built to scratch an itch.
