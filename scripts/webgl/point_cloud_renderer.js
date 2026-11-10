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
 * @fileoverview WebGL2 renderer for streamed 4D scenes.
 *
 * One renderer owns one canvas and draws one or more viewports (scissored
 * rectangles) that share an orbit. Each viewport shows one SceneStream: point
 * frames are drawn with the viewer's accumulation rule, and the current
 * frame's instance mesh (if the scene has meshes) is drawn opaque. GPU buffers
 * are sized from the container header and filled as frames arrive, so frames
 * render while the rest is still downloading. Rendering happens only when
 * something changed and the canvas is on screen.
 */

import {
  OrbitCamera,
  OrbitController,
  perspectiveProjection,
  validateFitOffsets,
  validateViewBounds,
} from './orbit_camera.js';
import {
  createProgram,
  getUniformLocations,
  MESH_FRAGMENT_SHADER,
  MESH_VERTEX_SHADER,
  POINT_FRAGMENT_SHADER,
  POINT_VERTEX_SHADER,
} from './shaders.js';

/** The originals' focal lengths are in CSS pixels of a ~600 px viewer. */
export const SUPPLEMENTARY_VIEWPORT_SIZE_PIXELS = 600;

/**
 * The originals' splats have sigma = 0.0194 world units (scale 0.02 through
 * their quaternion) and start in "Same 2D scale" mode: the covariance is
 * multiplied by (point_scale * 0.1 * z)^2, so on screen a splat keeps
 * sigma = 0.0194 * 0.1 * point_scale * focal pixels at any depth, where
 * point_scale is the viewer's default u_scale_modifier (from scenes.json).
 * Our discs span +-2.04 sigma, where the Gaussian has fallen to 1/8: the last
 * alpha-to-coverage level of a 4x multisampled canvas.
 */
const SPLAT_SIGMA_WORLD = 0.0194;
const SCREEN_SPACE_SCALE_FACTOR = 0.1;
const DISC_DIAMETER_IN_SIGMAS = 4.08;
const POINT_EDGE_FALLOFF = 2.08;
const NEAR_PLANE = 0.05;
const FAR_PLANE = 200;
const MESH_OPACITY = 0.95;
const BACKGROUND_COLOR = [1, 1, 1];
const MAXIMUM_PIXEL_RATIO = 2;
const MINIMUM_PIXEL_RATIO = 1;
const PIXEL_RATIO_REDUCTION = 0.75;
const SWAY_FRAME_INTERVAL_MILLISECONDS = 32;
const SLOW_FRAME_MILLISECONDS = 55;
const SLOW_FRAME_LIMIT = 12;

/** Thrown when the browser cannot create a WebGL 2 context. */
export class WebGlUnavailableError extends Error {
  constructor() {
    super('WebGL 2 is not available in this browser.');
    this.name = 'WebGlUnavailableError';
  }
}

/**
 * Frames drawn at `frameIndex` under an accumulation step, as in the
 * originals: frame t plus every earlier frame whose index is a multiple of
 * the step. Step 0 draws only frame t.
 * @param {number} frameIndex
 * @param {number} accumulationStep
 * @return {!Array<number>} Ascending frame indices.
 */
export function accumulatedFrameIndices(frameIndex, accumulationStep) {
  const indices = [];
  if (accumulationStep > 0) {
    for (let index = 0; index < frameIndex; index++) {
      if (index % accumulationStep === 0) indices.push(index);
    }
  }
  indices.push(frameIndex);
  return indices;
}

/**
 * @typedef {{x: number, y: number, width: number, height: number}}
 */
export let ViewportRectangle;

/**
 * One viewport filling the canvas.
 * @param {number} width
 * @param {number} height
 * @return {!Array<!ViewportRectangle>}
 */
export function singleViewportLayout(width, height) {
  return [{x: 0, y: 0, width, height}];
}

/**
 * @param {!Array<number>} counts
 * @return {!Int32Array} counts.length + 1 running totals starting at 0.
 */
function prefixSums(counts) {
  const sums = new Int32Array(counts.length + 1);
  counts.forEach((count, index) => { sums[index + 1] = sums[index] + count; });
  return sums;
}

/** GPU copy of one SceneStream inside one WebGL context. */
class GpuScene {
  /**
   * @param {!WebGL2RenderingContext} gl
   * @param {!Object} stream A SceneStream.
   * @param {function(): void} onChange
   */
  constructor(gl, stream, onChange) {
    this.gl = gl;
    this.stream = stream;
    this.onChange = onChange;
    /** @type {?Object} */
    this.header = null;
    /** @type {?Uint8Array} */
    this.frameReady = null;
    this.unsubscribe = stream.observe({
      onHeader: (header) => {
        this.allocate(header);
        this.onChange();
      },
      onFrame: (frameIndex, frame) => {
        this.upload(frameIndex, frame);
        this.onChange();
      },
    });
  }

  /**
   * Creates buffers sized for every frame in the header.
   * @param {!Object} header
   */
  allocate(header) {
    const gl = this.gl;
    const frames = header.frames;
    this.pointOffsets = prefixSums(frames.map((frame) => frame.point_count));
    const totalPoints = this.pointOffsets[frames.length];
    this.pointVertexArray = gl.createVertexArray();
    this.pointPositionBuffer = gl.createBuffer();
    this.pointColorBuffer = gl.createBuffer();
    gl.bindVertexArray(this.pointVertexArray);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.pointPositionBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, 6 * totalPoints, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.HALF_FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.pointColorBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, 3 * totalPoints, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 3, gl.UNSIGNED_BYTE, true, 0, 0);
    gl.bindVertexArray(null);

    if (header.has_meshes) {
      this.vertexOffsets =
          prefixSums(frames.map((frame) => frame.mesh_vertex_count));
      this.triangleOffsets =
          prefixSums(frames.map((frame) => frame.mesh_triangle_count));
      const totalVertices = this.vertexOffsets[frames.length];
      const totalTriangles = this.triangleOffsets[frames.length];
      this.meshVertexArray = gl.createVertexArray();
      this.meshPositionBuffer = gl.createBuffer();
      this.meshNormalBuffer = gl.createBuffer();
      this.meshColorBuffer = gl.createBuffer();
      this.meshIndexBuffer = gl.createBuffer();
      gl.bindVertexArray(this.meshVertexArray);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.meshPositionBuffer);
      gl.bufferData(gl.ARRAY_BUFFER, 6 * totalVertices, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 3, gl.HALF_FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.meshNormalBuffer);
      gl.bufferData(gl.ARRAY_BUFFER, 3 * totalVertices, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(1);
      gl.vertexAttribPointer(1, 3, gl.BYTE, true, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.meshColorBuffer);
      gl.bufferData(gl.ARRAY_BUFFER, 3 * totalVertices, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(2);
      gl.vertexAttribPointer(2, 3, gl.UNSIGNED_BYTE, true, 0, 0);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.meshIndexBuffer);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, 6 * totalTriangles,
                    gl.STATIC_DRAW);
      gl.bindVertexArray(null);
    }
    this.frameReady = new Uint8Array(frames.length);
    this.header = header;
  }

  /**
   * Copies one decoded frame into the preallocated buffers.
   * @param {number} frameIndex
   * @param {!Object} frame A DecodedFrame.
   */
  upload(frameIndex, frame) {
    const gl = this.gl;
    const frameHeader = this.header.frames[frameIndex];
    if (frame.points.positions.length !== 3 * frameHeader.point_count) {
      throw new Error(`Frame ${frameIndex}: point count mismatch`);
    }
    gl.bindVertexArray(null);
    const pointOffset = this.pointOffsets[frameIndex];
    gl.bindBuffer(gl.ARRAY_BUFFER, this.pointPositionBuffer);
    gl.bufferSubData(gl.ARRAY_BUFFER, 6 * pointOffset, frame.points.positions);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.pointColorBuffer);
    gl.bufferSubData(gl.ARRAY_BUFFER, 3 * pointOffset, frame.points.colors);
    if (frame.mesh) {
      if (frame.mesh.triangles.length !== 3 * frameHeader.mesh_triangle_count) {
        throw new Error(`Frame ${frameIndex}: triangle count mismatch`);
      }
      const vertexOffset = this.vertexOffsets[frameIndex];
      gl.bindBuffer(gl.ARRAY_BUFFER, this.meshPositionBuffer);
      gl.bufferSubData(gl.ARRAY_BUFFER, 6 * vertexOffset, frame.mesh.positions);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.meshNormalBuffer);
      gl.bufferSubData(gl.ARRAY_BUFFER, 3 * vertexOffset, frame.mesh.normals);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.meshColorBuffer);
      gl.bufferSubData(gl.ARRAY_BUFFER, 3 * vertexOffset, frame.mesh.colors);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.meshIndexBuffer);
      gl.bufferSubData(gl.ELEMENT_ARRAY_BUFFER,
                       6 * this.triangleOffsets[frameIndex],
                       frame.mesh.triangles);
    }
    this.frameReady[frameIndex] = 1;
  }

  /**
   * Draws the points of the given (ascending) frames that have arrived,
   * merging consecutive frames into one draw call.
   * @param {!Array<number>} frameIndices
   */
  drawPoints(frameIndices) {
    const gl = this.gl;
    gl.bindVertexArray(this.pointVertexArray);
    let rangeStart = -1;
    let rangeEnd = -1;
    const flush = () => {
      if (rangeStart < 0) return;
      const first = this.pointOffsets[rangeStart];
      const count = this.pointOffsets[rangeEnd + 1] - first;
      if (count > 0) gl.drawArrays(gl.POINTS, first, count);
    };
    for (const frameIndex of frameIndices) {
      if (!this.frameReady[frameIndex]) continue;
      if (rangeStart >= 0 && frameIndex === rangeEnd + 1) {
        rangeEnd = frameIndex;
        continue;
      }
      flush();
      rangeStart = rangeEnd = frameIndex;
    }
    flush();
    gl.bindVertexArray(null);
  }

  /**
   * Draws the instance mesh of one frame if it has arrived.
   * @param {number} frameIndex
   */
  drawMesh(frameIndex) {
    const triangleCount = this.header.frames[frameIndex].mesh_triangle_count;
    if (!this.frameReady[frameIndex] || triangleCount === 0) return;
    const gl = this.gl;
    const vertexOffset = this.vertexOffsets[frameIndex];
    gl.bindVertexArray(this.meshVertexArray);
    // WebGL 2 has no base-vertex draws: point the attributes at this frame.
    gl.bindBuffer(gl.ARRAY_BUFFER, this.meshPositionBuffer);
    gl.vertexAttribPointer(0, 3, gl.HALF_FLOAT, false, 0, 6 * vertexOffset);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.meshNormalBuffer);
    gl.vertexAttribPointer(1, 3, gl.BYTE, true, 0, 3 * vertexOffset);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.meshColorBuffer);
    gl.vertexAttribPointer(2, 3, gl.UNSIGNED_BYTE, true, 0, 3 * vertexOffset);
    gl.drawElements(gl.TRIANGLES, 3 * triangleCount, gl.UNSIGNED_SHORT,
                    6 * this.triangleOffsets[frameIndex]);
    gl.bindVertexArray(null);
  }

  /**
   * Stops listening and frees GPU memory.
   * @param {boolean} contextAlive False after a context loss.
   */
  dispose(contextAlive) {
    this.unsubscribe();
    if (!contextAlive || !this.header) return;
    const gl = this.gl;
    gl.deleteVertexArray(this.pointVertexArray);
    gl.deleteBuffer(this.pointPositionBuffer);
    gl.deleteBuffer(this.pointColorBuffer);
    if (this.header.has_meshes) {
      gl.deleteVertexArray(this.meshVertexArray);
      gl.deleteBuffer(this.meshPositionBuffer);
      gl.deleteBuffer(this.meshNormalBuffer);
      gl.deleteBuffer(this.meshColorBuffer);
      gl.deleteBuffer(this.meshIndexBuffer);
    }
  }
}

/**
 * @typedef {{
 *   stream: ?Object,
 *   scene: ?GpuScene,
 *   camera: ?OrbitCamera,
 *   accumulationStep: number,
 *   pointScale: number,
 *   viewBounds: ?Object,
 *   fitOffsets: ?Array<!Array<number>>,
 *   frameTargets: ?Array<!Array<number>>,
 * }}
 */
let ViewportState;

/** Draws streamed 4D scenes into one canvas. */
export class PointCloudRenderer {
  /**
   * @param {!HTMLCanvasElement} canvas
   * @param {{
   *   viewportCount: (number|undefined),
   *   layout: (function(number, number): !Array<!ViewportRectangle>|undefined),
   *   idleSway: (boolean|undefined),
   *   onContextLost: (function(): void|undefined),
   *   onContextRestored: (function(): void|undefined),
   * }=} options
   */
  constructor(canvas, {
    viewportCount = 1,
    layout = singleViewportLayout,
    idleSway = false,
    onContextLost = () => {},
    onContextRestored = () => {},
  } = {}) {
    this.canvas = canvas;
    this.layout = layout;
    this.onContextLost = onContextLost;
    this.onContextRestored = onContextRestored;
    /** @type {!Array<!ViewportState>} */
    this.viewports = Array.from({length: viewportCount}, () => ({
      stream: null,
      scene: null,
      camera: null,
      accumulationStep: 0,
      pointScale: 0,
      viewBounds: null,
      fitOffsets: null,
      frameTargets: null,
    }));
    this.frameIndex = 0;
    this.pixelRatioCap = MAXIMUM_PIXEL_RATIO;
    this.cssWidth = 0;
    this.cssHeight = 0;
    this.isVisible = false;
    this.needsRender = true;
    this.animationFrame = 0;
    this.lastRenderTime = 0;
    this.previousRenderWasSway = false;
    this.slowFrameCount = 0;
    this.contextLost = false;
    this.destroyed = false;

    this.initializeContext();
    this.orbit = new OrbitController(canvas, {
      onChange: () => this.requestRender(),
      regionSizeAt: (clientX, clientY) => this.regionSizeAt(clientX, clientY),
      idleSway,
    });
    this.handleContextLost = (event) => {
      event.preventDefault();
      this.contextLost = true;
      cancelAnimationFrame(this.animationFrame);
      this.animationFrame = 0;
      for (const viewport of this.viewports) {
        viewport.scene?.dispose(/* contextAlive= */ false);
        viewport.scene = null;
      }
      console.error(`WebGL context lost: ${canvas.getAttribute('aria-label')}`);
      this.onContextLost();
    };
    this.handleContextRestored = () => {
      this.initializeContext();
      this.contextLost = false;
      for (const viewport of this.viewports) {
        if (viewport.stream) {
          viewport.scene = new GpuScene(this.gl, viewport.stream,
                                        () => this.requestRender());
        }
      }
      this.onContextRestored();
      this.requestRender();
    };
    canvas.addEventListener('webglcontextlost', this.handleContextLost);
    canvas.addEventListener('webglcontextrestored', this.handleContextRestored);
    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(canvas);
    this.intersectionObserver = new IntersectionObserver((entries) => {
      this.isVisible = entries[entries.length - 1].isIntersecting;
      if (this.isVisible) this.scheduleFrame();
    });
    this.intersectionObserver.observe(canvas);
    this.resize();
  }

  /** Creates the context and programs (also after a context restore). */
  initializeContext() {
    const gl = this.canvas.getContext('webgl2', {
      antialias: true,
      alpha: false,
      depth: true,
      stencil: false,
      premultipliedAlpha: false,
      preserveDrawingBuffer: false,
    });
    if (!gl) throw new WebGlUnavailableError();
    this.gl = gl;
    this.pointProgram = createProgram(gl, POINT_VERTEX_SHADER,
                                      POINT_FRAGMENT_SHADER, 'Point');
    this.pointUniforms = getUniformLocations(gl, this.pointProgram, [
      'u_projection', 'u_view', 'u_point_diameter_pixels',
      'u_maximum_point_size', 'u_edge_falloff', 'u_hard_edge',
    ]);
    this.meshProgram = createProgram(gl, MESH_VERTEX_SHADER,
                                     MESH_FRAGMENT_SHADER, 'Mesh');
    this.meshUniforms = getUniformLocations(gl, this.meshProgram, [
      'u_projection', 'u_view', 'u_opacity', 'u_background_color',
    ]);
    this.maximumPointSize = gl.getParameter(gl.ALIASED_POINT_SIZE_RANGE)[1];
    // Without multisampling alpha-to-coverage degenerates to a hard 50 %
    // threshold; draw explicit hard-edged discs instead.
    this.useHardEdges = gl.getParameter(gl.SAMPLES) < 2;
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LESS);
  }

  /**
   * Shows `stream` in a viewport (null clears it).
   * @param {number} viewportIndex
   * @param {?Object} stream A SceneStream.
   * @param {number} accumulationStep From scenes.json.
   * @param {number} pointScale From scenes.json: the viewer's default splat
   *     scale modifier.
   * @param {!Object} viewBounds Box the camera centres on and fits
   *     (`view_bounds` from scenes.json, or a union of several).
   * @param {?Array<!Array<number>>=} fitOffsets Points relative to the box
   *     centre that the zoom fits instead of the box corners.
   * @param {?Array<!Array<number>>=} frameTargets One orbit centre per frame
   *     instead of the box centre, so the view follows a moving subject.
   */
  setViewportScene(viewportIndex, stream, accumulationStep, pointScale,
                   viewBounds, fitOffsets = null, frameTargets = null) {
    const viewport = this.viewports[viewportIndex];
    if (!viewport) throw new RangeError(`No viewport ${viewportIndex}`);
    if (!Number.isInteger(accumulationStep) || accumulationStep < 0) {
      throw new RangeError(`Invalid accumulation step ${accumulationStep}`);
    }
    if (!Number.isFinite(pointScale) || pointScale <= 0) {
      throw new RangeError(`Invalid point scale ${pointScale}`);
    }
    validateViewBounds(viewBounds);
    if (fitOffsets) validateFitOffsets(fitOffsets);
    // Same shape as fit offsets: a non-empty list of finite [x, y, z].
    if (frameTargets) validateFitOffsets(frameTargets);
    viewport.scene?.dispose(!this.contextLost);
    viewport.stream = stream;
    viewport.camera = null;
    viewport.accumulationStep = accumulationStep;
    viewport.pointScale = pointScale;
    viewport.viewBounds = viewBounds;
    viewport.fitOffsets = fitOffsets;
    viewport.frameTargets = frameTargets;
    viewport.scene = stream && !this.contextLost ?
        new GpuScene(this.gl, stream, () => this.requestRender()) :
        null;
    this.requestRender();
  }

  /**
   * @param {number} viewportIndex
   * @param {number} accumulationStep
   */
  setAccumulationStep(viewportIndex, accumulationStep) {
    if (!Number.isInteger(accumulationStep) || accumulationStep < 0) {
      throw new RangeError(`Invalid accumulation step ${accumulationStep}`);
    }
    this.viewports[viewportIndex].accumulationStep = accumulationStep;
    this.requestRender();
  }

  /**
   * Sets the time shown by every viewport.
   * @param {number} frameIndex
   */
  setFrame(frameIndex) {
    if (frameIndex === this.frameIndex) return;
    this.frameIndex = frameIndex;
    this.requestRender();
  }

  /**
   * How many of the frames due at the current time have arrived.
   * @param {number} viewportIndex
   * @return {{drawnFrames: number, dueFrames: number}}
   */
  viewportStatus(viewportIndex) {
    const viewport = this.viewports[viewportIndex];
    const scene = viewport.scene;
    if (!scene || !scene.header) return {drawnFrames: 0, dueFrames: 0};
    const frameIndex = Math.min(this.frameIndex, scene.header.frame_count - 1);
    const due = accumulatedFrameIndices(frameIndex, viewport.accumulationStep);
    const drawnFrames =
        due.filter((index) => scene.frameReady[index] === 1).length;
    return {drawnFrames, dueFrames: due.length};
  }

  /** Marks the canvas dirty and schedules a frame. */
  requestRender() {
    this.needsRender = true;
    this.scheduleFrame();
  }

  /** Requests an animation frame if one is useful. */
  scheduleFrame() {
    if (this.animationFrame || !this.isVisible || this.contextLost ||
        this.destroyed) {
      return;
    }
    this.animationFrame =
        requestAnimationFrame((now) => this.onAnimationFrame(now));
  }

  /** @param {number} now */
  onAnimationFrame(now) {
    this.animationFrame = 0;
    const swaying = this.orbit.swayAt(now).active;
    const swayFrameDue =
        swaying && now - this.lastRenderTime >= SWAY_FRAME_INTERVAL_MILLISECONDS;
    if (this.needsRender || swayFrameDue) {
      if (swaying && this.previousRenderWasSway) {
        this.trackFrameInterval(now - this.lastRenderTime);
      }
      this.needsRender = false;
      this.render(now);
      this.lastRenderTime = now;
      this.previousRenderWasSway = swaying;
    }
    if (swaying) this.scheduleFrame();
  }

  /**
   * Lowers the resolution if continuous rendering cannot keep ~20 fps.
   * @param {number} interval Milliseconds since the previous render.
   */
  trackFrameInterval(interval) {
    if (interval > SLOW_FRAME_MILLISECONDS) {
      this.slowFrameCount += 1;
    } else {
      this.slowFrameCount = Math.max(0, this.slowFrameCount - 1);
    }
    if (this.slowFrameCount >= SLOW_FRAME_LIMIT &&
        this.pixelRatioCap > MINIMUM_PIXEL_RATIO) {
      this.pixelRatioCap = Math.max(MINIMUM_PIXEL_RATIO,
                                    this.pixelRatioCap * PIXEL_RATIO_REDUCTION);
      this.slowFrameCount = 0;
      this.resize();
    }
  }

  /** Matches the drawing buffer to the canvas's CSS size. */
  resize() {
    this.cssWidth = this.canvas.clientWidth;
    this.cssHeight = this.canvas.clientHeight;
    if (!this.cssWidth || !this.cssHeight) return;
    const pixelRatio = Math.max(
        MINIMUM_PIXEL_RATIO,
        Math.min(window.devicePixelRatio || 1, this.pixelRatioCap));
    const width = Math.round(this.cssWidth * pixelRatio);
    const height = Math.round(this.cssHeight * pixelRatio);
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
    }
    this.requestRender();
  }

  /**
   * CSS size of the viewport under a pointer position.
   * @param {number} clientX
   * @param {number} clientY
   * @return {{width: number, height: number}}
   */
  regionSizeAt(clientX, clientY) {
    const bounds = this.canvas.getBoundingClientRect();
    const x = clientX - bounds.left;
    const y = clientY - bounds.top;
    const rectangles = this.layout(this.cssWidth, this.cssHeight);
    const hit = rectangles.find(
        (rectangle) => x >= rectangle.x && x < rectangle.x + rectangle.width &&
            y >= rectangle.y && y < rectangle.y + rectangle.height);
    return hit || rectangles[0];
  }

  /** @param {number} now */
  render(now) {
    if (!this.cssWidth || !this.cssHeight) return;
    const gl = this.gl;
    const orientation = this.orbit.orientationAt(now);
    const scale = this.canvas.width / this.cssWidth;
    gl.disable(gl.SCISSOR_TEST);
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.clearColor(BACKGROUND_COLOR[0], BACKGROUND_COLOR[1], BACKGROUND_COLOR[2],
                  1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.SCISSOR_TEST);
    const rectangles = this.layout(this.cssWidth, this.cssHeight);
    if (rectangles.length !== this.viewports.length) {
      throw new Error(`Layout returned ${rectangles.length} viewports for ` +
                      `${this.viewports.length}`);
    }
    rectangles.forEach((rectangle, viewportIndex) => {
      this.renderViewport(this.viewports[viewportIndex], rectangle, scale,
                          orientation);
    });
    gl.disable(gl.SCISSOR_TEST);
  }

  /**
   * @param {!ViewportState} viewport
   * @param {!ViewportRectangle} rectangle CSS pixels.
   * @param {number} scale Device pixels per CSS pixel.
   * @param {{yaw: number, pitch: number}} orientation
   */
  renderViewport(viewport, rectangle, scale, orientation) {
    const scene = viewport.scene;
    if (!scene || !scene.header) return;
    if (!viewport.camera) {
      viewport.camera = new OrbitCamera(scene.header.camera, viewport.viewBounds,
                                        viewport.fitOffsets);
    }
    const gl = this.gl;
    const left = Math.round(rectangle.x * scale);
    const top = Math.round(rectangle.y * scale);
    const width = Math.round((rectangle.x + rectangle.width) * scale) - left;
    const height = Math.round((rectangle.y + rectangle.height) * scale) - top;
    if (width <= 0 || height <= 0) return;
    const bottom = this.canvas.height - top - height;
    gl.viewport(left, bottom, width, height);
    gl.scissor(left, bottom, width, height);

    const camera = viewport.camera;
    const focalX = camera.focalLengthX * scale *
        Math.min(rectangle.width, rectangle.height) /
        SUPPLEMENTARY_VIEWPORT_SIZE_PIXELS;
    const focalY = focalX * camera.focalLengthY / camera.focalLengthX;
    const projection = perspectiveProjection(focalX, focalY, width, height,
                                             NEAR_PLANE, FAR_PLANE);
    const distance = camera.fitDistance(focalX, focalY, width, height);
    const frameIndex = Math.min(this.frameIndex, scene.header.frame_count - 1);
    if (viewport.frameTargets &&
        viewport.frameTargets.length !== scene.header.frame_count) {
      throw new Error(`${viewport.frameTargets.length} frame targets for ` +
                      `${scene.header.frame_count} frames`);
    }
    const target =
        viewport.frameTargets ? viewport.frameTargets[frameIndex] : camera.target;
    const view =
        camera.viewMatrix(orientation.yaw, orientation.pitch, distance, target);

    if (scene.header.has_meshes) {
      gl.useProgram(this.meshProgram);
      gl.uniformMatrix4fv(this.meshUniforms.u_projection, false, projection);
      gl.uniformMatrix4fv(this.meshUniforms.u_view, false, view);
      gl.uniform1f(this.meshUniforms.u_opacity, MESH_OPACITY);
      gl.uniform3fv(this.meshUniforms.u_background_color, BACKGROUND_COLOR);
      scene.drawMesh(frameIndex);
    }

    gl.useProgram(this.pointProgram);
    gl.uniformMatrix4fv(this.pointUniforms.u_projection, false, projection);
    gl.uniformMatrix4fv(this.pointUniforms.u_view, false, view);
    gl.uniform1f(this.pointUniforms.u_point_diameter_pixels,
                 DISC_DIAMETER_IN_SIGMAS * SPLAT_SIGMA_WORLD *
                     SCREEN_SPACE_SCALE_FACTOR * viewport.pointScale * focalX);
    gl.uniform1f(this.pointUniforms.u_maximum_point_size, this.maximumPointSize);
    gl.uniform1f(this.pointUniforms.u_edge_falloff, POINT_EDGE_FALLOFF);
    gl.uniform1i(this.pointUniforms.u_hard_edge, this.useHardEdges ? 1 : 0);
    if (!this.useHardEdges) gl.enable(gl.SAMPLE_ALPHA_TO_COVERAGE);
    scene.drawPoints(
        accumulatedFrameIndices(frameIndex, viewport.accumulationStep));
    gl.disable(gl.SAMPLE_ALPHA_TO_COVERAGE);
  }

  /** Frees GPU memory and stops observers. */
  destroy() {
    this.destroyed = true;
    cancelAnimationFrame(this.animationFrame);
    this.resizeObserver.disconnect();
    this.intersectionObserver.disconnect();
    this.orbit.destroy();
    for (const viewport of this.viewports) {
      viewport.scene?.dispose(!this.contextLost);
      viewport.scene = null;
    }
  }
}
