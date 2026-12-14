# 2. Texel splatting is drawn by a second view over the scene

## Status

Accepted

## Context

The Demo is drawn as pixel art that holds still while the camera turns and moves, using texel splatting (Ebert, arXiv 2603.14587). The reference implementation is a complete WebGPU renderer of its own. We wanted the look without leaving `@pixi/3d`, and without losing the WebGL2 fallback.

Two cheaper routes were tried first and dropped:

- **A post effect that pixelates the finished picture by depth.** It cannot know a block's depth before deciding which pixels belong to it, so block edges tear on anything near the camera.
- **Porting the reference renderer.** It would replace `@pixi/3d` for everything but the HUD and is WebGPU only.

## Decision

The scene keeps its own `View3D`, which is no longer seen. A second `View3D` is drawn over it and shows the whole picture:

- Twelve extra cameras in the scene's view film it from a fixed point near the camera (a probe) into a small cube map: colour, and distance with surface normal. The distance comes from a `MeshPass` with an override shader.
- The second view holds one quad per captured texel. A vertex shader stands each quad on the surface its texel saw.
- Each probe's cube map is turned to face the way the camera was looking when the probe was placed, so the blocks start out square to the screen. A cube fixed to the world's axes puts them at whatever angle the camera is at, and every edge becomes a diagonal sawtooth.
- Two probes take turns. When the camera strays from the one in use, the other takes over and the old one dissolves away.

## Consequences

- Every opaque mesh must join the `texelDistance` pass to be seen at all. `splat.ts` sweeps the scene for new meshes and opts them in; a mesh it cannot handle is invisible.
- See-through things cannot be splatted. They go in the splat view's `overlay` and are drawn as they are, so they are not pixelated. Today that is only the engine trail.
- The sky and the bloom belong to the second view. The scene view's own background and post effects are never seen.
- Anything thinner than a texel breaks up, so thin shapes need thickening when the splat is on (the Warp streaks are).
- Picking, the HUD and the Simulation are untouched: they work on the scene's view, which sits underneath with the same camera.
- The scene is drawn twelve more times a frame at low resolution. Measured cost is under 1 ms a frame at 1280x720.
- `?splat=off` shows the scene's own view, for comparison and as a fallback.
