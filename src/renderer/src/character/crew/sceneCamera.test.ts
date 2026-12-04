import { describe, expect, it } from "vitest";
import { boundCamera, type CameraFrame, keepCameraPoint, zoomCamera } from "./sceneCamera";

const scene: CameraFrame = {
  room: { left: 300, right: 660, top: 78, bottom: 494 },
  scene: { left: -210, right: 510, top: -280, bottom: 280 },
  rest: { x: 405, y: 286, scale: 0.5 },
};

describe("crew camera (approved pan-and-zoom plan)", () => {
  it("stops at either scene edge and keeps the original seat on an axis without overflow", () => {
    expect(boundCamera(scene, { x: 960, y: 960, scale: 1 })).toEqual({ x: 510, y: 358, scale: 1 });
    expect(boundCamera(scene, { x: 0, y: 0, scale: 1 })).toEqual({ x: 150, y: 214, scale: 1 });
    expect(boundCamera(scene, { x: 960, y: 960, scale: 0.5 })).toEqual(scene.rest);
  });

  it("retains the world point under the pointer and at the middle after a symmetric resize", () => {
    const zoom = zoomCamera(scene, scene.rest, 2, { x: 465, y: 286 });
    expect(zoom).toEqual({ x: 345, y: 286, scale: 1 });
    const resized = { ...scene, room: { ...scene.room, left: 350, right: 710 } };
    expect(keepCameraPoint(resized, zoom, scene.room)).toEqual({ x: 395, y: 286, scale: 1 });
    expect(zoomCamera(scene, zoom, 0, { x: 465, y: 286 })).toEqual(scene.rest);
  });

  it("samples resized rooms and roster reaches without crossing a scene edge or a zoom limit", () => {
    let seed = 8776;
    const read = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 2 ** 32;
    };
    for (let i = 0; i < 1200; i++) {
      const left = read() < 0.5 ? 0 : 300;
      const room = { left, right: left + 360 + read() * 1200, top: 78, bottom: 494 + read() * 440 };
      const reach = {
        left: -150 - read() * 300,
        right: 150 + read() * 1600,
        top: -280,
        bottom: 280,
      };
      const fit = Math.max(
        0.3,
        Math.min(
          1,
          (room.right - room.left) / (reach.right - reach.left),
          (room.bottom - room.top) / 560,
        ),
      );
      const frame = {
        room,
        scene: reach,
        rest: { x: (room.right + left) / 2, y: (room.bottom + room.top) / 2, scale: fit },
      };
      const camera = zoomCamera(frame, frame.rest, read() * 2, {
        x: left + read() * (room.right - left),
        y: room.top + read() * (room.bottom - room.top),
      });
      const panned = boundCamera(frame, {
        ...camera,
        x: camera.x + (read() - 0.5) * 1800,
        y: camera.y + (read() - 0.5) * 1000,
      });
      expect(panned.scale).toBeGreaterThanOrEqual(fit);
      expect(panned.scale).toBeLessThanOrEqual(1);
      const sides = [
        [
          panned.x + reach.left * panned.scale,
          panned.x + reach.right * panned.scale,
          room.left,
          room.right,
        ],
        [
          panned.y + reach.top * panned.scale,
          panned.y + reach.bottom * panned.scale,
          room.top,
          room.bottom,
        ],
      ] as const;
      for (const [start, end, first, last] of sides) {
        if (end - start >= last - first) {
          expect(start - first).toBeLessThanOrEqual(1e-8);
          expect(last - end).toBeLessThanOrEqual(1e-8);
        } else {
          expect(first - start).toBeLessThanOrEqual(1e-8);
          expect(end - last).toBeLessThanOrEqual(1e-8);
        }
      }
    }
  });
});
