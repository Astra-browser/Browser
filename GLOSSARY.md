# Astra

A browser whose interface, gestures and words are Astra's, built on a pinned
Firefox engine. This context is the language we use to decide what Astra builds
and what it takes from upstream.

## Language

### Adoption

**Surface**:
Anything a person can see or act on that Astra draws and wires itself.
_Avoid_: screen, view, page, panel

**Adopt**:
Replace an Astra implementation with the upstream one and delete ours.
_Avoid_: port, migrate, take

**Wrap**:
Upstream owns the state and the mechanism; Astra owns every pixel, gesture and
word on top of it.
_Avoid_: skin, reskin, restyle

**Suppress**:
The capability stays in the engine, but no Firefox interface answers a person's
action.
_Avoid_: hide, disable

**Gap-fill**:
Astra builds the whole thing because upstream has no equivalent.
_Avoid_: custom, native replacement

**Duplicate**:
An Astra module whose job an upstream service already performs.
_Avoid_: reimplementation, fork

### Identity

**Profile**:
An in-window identity a person switches to without restarting; backed by a
container and its own Space.
_Avoid_: workspace, account, user

**Profile directory**:
Gecko's on-disk profile, chosen before the process starts and changeable only
by restarting.
_Avoid_: profile, native profile
