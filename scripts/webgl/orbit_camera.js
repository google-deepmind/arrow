/*
 * Copyright 2026 Google LLC
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

/**
 * @fileoverview Orbit camera for the streamed scenes, plus the
 * pointer/keyboard controller that drives it.
 *
 * Cameras use the OpenCV convention (+z forward, +y down). The camera keeps
 * the orientation R of the supplementary viewer's default camera, but orbits
 * the centre c of the scene's robust bounding box (`view_bounds` in
 * scenes.json) instead of a point in front of that camera:
 *   C' = T(c) · R · Ry(yaw) · Rx(-pitch) · T(0, 0, -d)
 * Positive pitch looks down on the scene. The distance d is the smallest one
 * at which all eight box corners (or, for the hero, the stream's `fit_points`
 * outline), seen from the default orientation, project inside the viewport
 * with a margin; it does not change while orbiting.
 * All matrices are column-major Float32Array(16), as WebGL expects.
 */

export const YAW_LIMIT = 1.35;
export const PITCH_LIMIT = 1.05;
/** Starting view: 25 degrees to the side, 12 degrees from above. */
export const DEFAULT_YAW = 25 * Math.PI / 180;
export const DEFAULT_PITCH = 12 * Math.PI / 180;
/** Fraction of the viewport kept free on each side when fitting the box. */
const FIT_MARGIN = 0.06;
/** Smallest allowed depth of a box corner in front of the camera. */
const MINIMUM_CORNER_DEPTH = 0.1;
const DRAG_GAIN = 4.0;
const KEYBOARD_STEP = 0.08;
const IDLE_DELAY_MILLISECONDS = 2500;
const SWAY_RAMP_MILLISECONDS = 2000;
const SWAY_YAW_AMPLITUDE = 0.3;
const SWAY_YAW_PERIOD_MILLISECONDS = 10000;
const SWAY_PITCH_AMPLITUDE = 0.06;
const SWAY_PITCH_PERIOD_MILLISECONDS = 14000;

/**
 * @param {!Float32Array} a
 * @param {!Float32Array} b
 * @return {!Float32Array} a · b
 */
export function multiplyMatrices(a, b) {
  const product = new Float32Array(16);
  for (let column = 0; column < 4; column++) {
    for (let row = 0; row < 4; row++) {
      let sum = 0;
      for (let inner = 0; inner < 4; inner++) {
        sum += a[inner * 4 + row] * b[column * 4 + inner];
      }
      product[column * 4 + row] = sum;
    }
  }
  return product;
}

/**
 * Inverts a rigid transform (rotation + translation): [R | t] -> [Rᵀ | -Rᵀt].
 * @param {!Float32Array} matrix
 * @return {!Float32Array}
 */
export function invertRigidTransform(matrix) {
  const inverse = new Float32Array(16);
  inverse[0] = matrix[0];
  inverse[1] = matrix[4];
  inverse[2] = matrix[8];
  inverse[4] = matrix[1];
  inverse[5] = matrix[5];
  inverse[6] = matrix[9];
  inverse[8] = matrix[2];
  inverse[9] = matrix[6];
  inverse[10] = matrix[10];
  const tx = matrix[12], ty = matrix[13], tz = matrix[14];
  inverse[12] = -(matrix[0] * tx + matrix[1] * ty + matrix[2] * tz);
  inverse[13] = -(matrix[4] * tx + matrix[5] * ty + matrix[6] * tz);
  inverse[14] = -(matrix[8] * tx + matrix[9] * ty + matrix[10] * tz);
  inverse[15] = 1;
  return inverse;
}

/**
 * @param {number} x
 * @param {number} y
 * @param {number} z
 * @return {!Float32Array}
 */
function translationMatrix(x, y, z) {
  return new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1]);
}

/**
 * Right-handed rotation about +y (same as gl-matrix / the viewers' rotate4).
 * @param {number} angle Radians.
 * @return {!Float32Array}
 */
function rotationAboutY(angle) {
  const cosine = Math.cos(angle), sine = Math.sin(angle);
  return new Float32Array(
      [cosine, 0, -sine, 0, 0, 1, 0, 0, sine, 0, cosine, 0, 0, 0, 0, 1]);
}

/**
 * Right-handed rotation about +x.
 * @param {number} angle Radians.
 * @return {!Float32Array}
 */
function rotationAboutX(angle) {
  const cosine = Math.cos(angle), sine = Math.sin(angle);
  return new Float32Array(
      [1, 0, 0, 0, 0, cosine, sine, 0, 0, -sine, cosine, 0, 0, 0, 0, 1]);
}

/**
 * Perspective projection matching the viewers (principal point at the centre,
 * y flipped for the OpenCV convention), with OpenGL clip-space depth.
 * @param {number} focalX Focal length in device pixels.
 * @param {number} focalY Focal length in device pixels.
 * @param {number} width Viewport width in device pixels.
 * @param {number} height Viewport height in device pixels.
 * @param {number} near
 * @param {number} far
 * @return {!Float32Array}
 */
export function perspectiveProjection(focalX, focalY, width, height, near,
                                      far) {
  const projection = new Float32Array(16);
  projection[0] = (2 * focalX) / width;
  projection[5] = -(2 * focalY) / height;
  projection[10] = (far + near) / (far - near);
  projection[11] = 1;
  projection[14] = (-2 * far * near) / (far - near);
  return projection;
}

/**
 * @param {number} value
 * @param {number} limit
 * @return {number}
 */
function clampSymmetric(value, limit) {
  return Math.max(-limit, Math.min(limit, value));
}

/**
 * @typedef {{minimum: !Array<number>, maximum: !Array<number>}}
 */
export let ViewBounds;

/**
 * Throws unless `bounds` is a finite, non-degenerate box.
 * @param {*} bounds
 * @return {!ViewBounds}
 */
export function validateViewBounds(bounds) {
  const isTriple = (values) => Array.isArray(values) && values.length === 3 &&
      values.every(Number.isFinite);
  if (!bounds || !isTriple(bounds.minimum) || !isTriple(bounds.maximum) ||
      bounds.minimum.some((value, axis) => value >= bounds.maximum[axis])) {
    throw new Error(`Invalid view bounds ${JSON.stringify(bounds)}`);
  }
  return bounds;
}

/**
 * Smallest box containing every given box.
 * @param {...!ViewBounds} boxes
 * @return {!ViewBounds}
 */
export function unionViewBounds(...boxes) {
  if (!boxes.length) throw new Error('unionViewBounds needs at least one box');
  boxes.forEach(validateViewBounds);
  return {
    minimum: [0, 1, 2].map((axis) =>
        Math.min(...boxes.map((box) => box.minimum[axis]))),
    maximum: [0, 1, 2].map((axis) =>
        Math.max(...boxes.map((box) => box.maximum[axis]))),
  };
}

/**
 * Applies the 3x3 rotation part of a column-major 4x4 matrix, transposed.
 * @param {!Float32Array} matrix
 * @param {!Array<number>} vector
 * @return {!Array<number>} Rᵀ · vector.
 */
function applyTransposedRotation(matrix, vector) {
  return [0, 1, 2].map((row) => matrix[row * 4] * vector[0] +
      matrix[row * 4 + 1] * vector[1] + matrix[row * 4 + 2] * vector[2]);
}

/**
 * Throws unless `offsets` is a non-empty list of finite [x, y, z] triples.
 * @param {*} offsets
 * @return {!Array<!Array<number>>}
 */
export function validateFitOffsets(offsets) {
  if (!Array.isArray(offsets) || offsets.length === 0 ||
      !offsets.every((offset) => Array.isArray(offset) && offset.length === 3 &&
                         offset.every(Number.isFinite))) {
    throw new Error(`Invalid fit offsets ${JSON.stringify(offsets)}`);
  }
  return offsets;
}

/**
 * Offsets of world points from the centre of `viewBounds`.
 * @param {!Array<!Array<number>>} points World positions (`fit_points`).
 * @param {!ViewBounds} viewBounds
 * @return {!Array<!Array<number>>}
 */
export function offsetsFromBoundsCentre(points, viewBounds) {
  validateViewBounds(viewBounds);
  const centre = [0, 1, 2].map((axis) =>
      (viewBounds.minimum[axis] + viewBounds.maximum[axis]) / 2);
  return validateFitOffsets(points).map((point) =>
      point.map((value, axis) => value - centre[axis]));
}

/** Orbit around a scene's bounding box, oriented like the viewer's camera. */
export class OrbitCamera {
  /**
   * @param {!Object} camera The `camera` object of a scene container header.
   * @param {!ViewBounds} viewBounds Box to centre on (and fit, by default).
   * @param {?Array<!Array<number>>=} fitOffsets Points, relative to the box
   *     centre, that must fit the viewport at the starting view. Defaults to
   *     the eight box corners.
   */
  constructor(camera, viewBounds, fitOffsets = null) {
    validateViewBounds(viewBounds);
    const rotation = camera.rotation;
    /** Camera-to-world rotation of the viewer's default camera. */
    this.rotation = new Float32Array([
      rotation[0][0], rotation[1][0], rotation[2][0], 0,
      rotation[0][1], rotation[1][1], rotation[2][1], 0,
      rotation[0][2], rotation[1][2], rotation[2][2], 0,
      0, 0, 0, 1,
    ]);
    this.target = [0, 1, 2].map((axis) =>
        (viewBounds.minimum[axis] + viewBounds.maximum[axis]) / 2);
    /** Points relative to the target that the fit keeps in view. */
    this.fitOffsets = [];
    if (fitOffsets) {
      this.fitOffsets = validateFitOffsets(fitOffsets);
    } else {
      for (const x of [viewBounds.minimum[0], viewBounds.maximum[0]]) {
        for (const y of [viewBounds.minimum[1], viewBounds.maximum[1]]) {
          for (const z of [viewBounds.minimum[2], viewBounds.maximum[2]]) {
            this.fitOffsets.push([x - this.target[0], y - this.target[1],
                                  z - this.target[2]]);
          }
        }
      }
    }
    this.focalLengthX = camera.focal_length_x;
    this.focalLengthY = camera.focal_length_y;
  }

  /**
   * Camera-to-world rotation after orbiting.
   * @param {number} yaw Radians.
   * @param {number} pitch Radians.
   * @return {!Float32Array}
   */
  orbitRotation(yaw, pitch) {
    return multiplyMatrices(
        multiplyMatrices(this.rotation, rotationAboutY(yaw)),
        rotationAboutX(-pitch));
  }

  /**
   * Smallest distance at which the fit points, seen from the default
   * orientation, fit the viewport with FIT_MARGIN on every side.
   * @param {number} focalX Focal length in device pixels.
   * @param {number} focalY Focal length in device pixels.
   * @param {number} width Viewport width in device pixels.
   * @param {number} height Viewport height in device pixels.
   * @return {number}
   */
  fitDistance(focalX, focalY, width, height) {
    const rotation = this.orbitRotation(DEFAULT_YAW, DEFAULT_PITCH);
    const halfWidth = (width / 2) * (1 - 2 * FIT_MARGIN);
    const halfHeight = (height / 2) * (1 - 2 * FIT_MARGIN);
    let distance = 0;
    for (const offset of this.fitOffsets) {
      // Point in camera coordinates relative to the target; the camera sits
      // at depth -distance, so the point's depth is z + distance and it
      // projects inside when focal * |x| / (z + distance) <= half size.
      const [x, y, z] = applyTransposedRotation(rotation, offset);
      distance = Math.max(distance, (focalX * Math.abs(x)) / halfWidth - z,
                          (focalY * Math.abs(y)) / halfHeight - z,
                          MINIMUM_CORNER_DEPTH - z);
    }
    if (!Number.isFinite(distance) || distance <= 0) {
      throw new Error(`Cannot fit view bounds: distance ${distance}`);
    }
    return distance;
  }

  /**
   * @param {number} yaw Radians.
   * @param {number} pitch Radians.
   * @param {number} distance From fitDistance.
   * @param {!Array<number>=} target World point to orbit; defaults to the box
   *     centre.
   * @return {!Float32Array} World-to-camera matrix.
   */
  viewMatrix(yaw, pitch, distance, target = this.target) {
    let cameraToWorld = multiplyMatrices(
        translationMatrix(target[0], target[1], target[2]),
        this.orbitRotation(yaw, pitch));
    cameraToWorld = multiplyMatrices(cameraToWorld,
                                     translationMatrix(0, 0, -distance));
    return invertRigidTransform(cameraToWorld);
  }
}

/**
 * Turns drags, arrow keys and double-clicks on an element into a shared
 * yaw/pitch, with an optional slow sway once the user has been idle.
 */
export class OrbitController {
  /**
   * @param {!HTMLElement} element The canvas.
   * @param {{
   *   onChange: function(): void,
   *   regionSizeAt: function(number, number): {width: number, height: number},
   *   idleSway: boolean,
   * }} options `regionSizeAt(clientX, clientY)` returns the CSS size of the
   *     viewport under the pointer; drags are normalized by it like the
   *     originals normalize by their iframe size.
   */
  constructor(element, {onChange, regionSizeAt, idleSway}) {
    this.element = element;
    this.onChange = onChange;
    this.regionSizeAt = regionSizeAt;
    this.yaw = DEFAULT_YAW;
    this.pitch = DEFAULT_PITCH;
    this.reducedMotionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
    this.idleSway = idleSway;
    this.lastInteractionTime = performance.now();
    this.swayStartTime = this.lastInteractionTime + IDLE_DELAY_MILLISECONDS;
    /** @type {?{pointerId: number, x: number, y: number, isTouch: boolean}} */
    this.drag = null;
    this.idleTimer = 0;

    element.addEventListener('pointerdown', (event) => this.onPointerDown(event));
    element.addEventListener('pointermove', (event) => this.onPointerMove(event));
    element.addEventListener('pointerup', (event) => this.onPointerEnd(event));
    element.addEventListener('pointercancel', (event) => this.onPointerEnd(event));
    element.addEventListener('dblclick', () => this.reset());
    element.addEventListener('keydown', (event) => this.onKeyDown(event));
    this.scheduleIdleWake();
  }

  /** @return {boolean} */
  get isSwayEnabled() {
    return this.idleSway && !this.reducedMotionQuery.matches;
  }

  /**
   * Sway offset at time `now`, zero while interacting or before idle.
   * @param {number} now performance.now() timestamp.
   * @return {{yaw: number, pitch: number, active: boolean}}
   */
  swayAt(now) {
    if (!this.isSwayEnabled || this.drag || now < this.swayStartTime) {
      return {yaw: 0, pitch: 0, active: false};
    }
    const elapsed = now - this.swayStartTime;
    const ramp = Math.min(1, elapsed / SWAY_RAMP_MILLISECONDS);
    const smoothRamp = ramp * ramp * (3 - 2 * ramp);
    return {
      yaw: smoothRamp * SWAY_YAW_AMPLITUDE *
          Math.sin((2 * Math.PI * elapsed) / SWAY_YAW_PERIOD_MILLISECONDS),
      pitch: smoothRamp * SWAY_PITCH_AMPLITUDE *
          Math.sin((2 * Math.PI * elapsed) / SWAY_PITCH_PERIOD_MILLISECONDS),
      active: true,
    };
  }

  /**
   * Orientation to render at time `now`.
   * @param {number} now
   * @return {{yaw: number, pitch: number, swaying: boolean}}
   */
  orientationAt(now) {
    const sway = this.swayAt(now);
    return {
      yaw: clampSymmetric(this.yaw + sway.yaw, YAW_LIMIT),
      pitch: clampSymmetric(this.pitch + sway.pitch, PITCH_LIMIT),
      swaying: sway.active,
    };
  }

  /** Freezes the current sway into the user orientation and restarts idle. */
  markInteraction() {
    const now = performance.now();
    const orientation = this.orientationAt(now);
    this.yaw = orientation.yaw;
    this.pitch = orientation.pitch;
    this.lastInteractionTime = now;
    this.swayStartTime = now + IDLE_DELAY_MILLISECONDS;
    this.scheduleIdleWake();
  }

  /** Asks for a render when the idle sway is due to start. */
  scheduleIdleWake() {
    clearTimeout(this.idleTimer);
    if (!this.isSwayEnabled) return;
    const delay = Math.max(0, this.swayStartTime - performance.now()) + 16;
    this.idleTimer = setTimeout(() => this.onChange(), delay);
  }

  /** Returns to the default three-quarter view. */
  reset() {
    this.markInteraction();
    this.yaw = DEFAULT_YAW;
    this.pitch = DEFAULT_PITCH;
    this.onChange();
  }

  /**
   * @param {number} deltaYaw
   * @param {number} deltaPitch
   */
  rotateBy(deltaYaw, deltaPitch) {
    this.yaw = clampSymmetric(this.yaw + deltaYaw, YAW_LIMIT);
    this.pitch = clampSymmetric(this.pitch + deltaPitch, PITCH_LIMIT);
    this.onChange();
  }

  /** @param {!PointerEvent} event */
  onPointerDown(event) {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    if (this.drag) return;
    this.markInteraction();
    this.drag = {
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      isTouch: event.pointerType === 'touch',
    };
    this.element.setPointerCapture(event.pointerId);
    this.element.classList.add('is-dragging');
  }

  /** @param {!PointerEvent} event */
  onPointerMove(event) {
    if (!this.drag || event.pointerId !== this.drag.pointerId) return;
    const region = this.regionSizeAt(event.clientX, event.clientY);
    const deltaYaw =
        (DRAG_GAIN * (event.clientX - this.drag.x)) / Math.max(1, region.width);
    // Touch drags only orbit horizontally; vertical swipes scroll the page.
    const deltaPitch = this.drag.isTouch ?
        0 :
        (DRAG_GAIN * (event.clientY - this.drag.y)) / Math.max(1, region.height);
    this.drag.x = event.clientX;
    this.drag.y = event.clientY;
    this.rotateBy(deltaYaw, deltaPitch);
  }

  /** @param {!PointerEvent} event */
  onPointerEnd(event) {
    if (!this.drag || event.pointerId !== this.drag.pointerId) return;
    this.drag = null;
    this.element.classList.remove('is-dragging');
    this.markInteraction();
    this.onChange();
  }

  /** @param {!KeyboardEvent} event */
  onKeyDown(event) {
    const steps = {
      ArrowLeft: [-KEYBOARD_STEP, 0],
      ArrowRight: [KEYBOARD_STEP, 0],
      ArrowUp: [0, -KEYBOARD_STEP],
      ArrowDown: [0, KEYBOARD_STEP],
    };
    if (event.key === 'Home' || event.key === '0') {
      event.preventDefault();
      this.reset();
      return;
    }
    const step = steps[event.key];
    if (!step) return;
    event.preventDefault();
    this.markInteraction();
    this.rotateBy(step[0], step[1]);
  }

  /** Stops timers. */
  destroy() {
    clearTimeout(this.idleTimer);
  }
}
