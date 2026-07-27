# A deliberately BARE Ubuntu 24.04 box — the local stand-in for a fresh cloud VM.
#
# The point is what is NOT here: no node, no npm, no ffmpeg, no python venv, no
# build tools. `ops/orbit.sh bootstrap` has to install all of it. Pre-installing
# anything would test a box we never actually deploy to.
#
# Only git + curl + sudo are seeded, matching the plan's stated starting point
# ("the machine has access to GitHub").
FROM ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update -qq \
 && apt-get install -y -qq --no-install-recommends \
      git curl ca-certificates sudo \
 && rm -rf /var/lib/apt/lists/*

# systemd is absent by design: the container path exercises orbit.sh's
# no-systemd service mode, which is the same code path minus the unit files.

WORKDIR /root/code/orbit
CMD ["/bin/bash"]
