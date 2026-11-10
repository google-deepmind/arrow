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
 * @fileoverview Exact port of the supplementary viewers' planar decoders and a
 * strict parser for the "4RW1" scene container written by
 * tools/build_website_assets.py.
 *
 * Point blocks hold 9 bytes per point as nine planes of N bytes each:
 * [x_high, y_high, z_high, x_low, y_low, z_low, red, green, blue]. Positions
 * are delta-coded float16 bit patterns, colours delta-coded uint8. Mesh blocks
 * use the same scheme: vertex positions as 6 planes, vertex colours as 3
 * planes, triangle indices as 6 planes (3 uint16 corners per triangle).
 */

export const CONTAINER_MAGIC = '4RW1';
export const CONTAINER_FORMAT = '4rrow-scene';
export const CONTAINER_VERSION = 1;
export const CONTAINER_PREFIX_BYTE_LENGTH = 8;
export const BYTES_PER_POINT = 9;
export const BYTES_PER_MESH_VERTEX = 6;
export const BYTES_PER_MESH_COLOR = 3;
export const BYTES_PER_MESH_TRIANGLE = 6;

const MAXIMUM_HEADER_BYTE_LENGTH = 1 << 20;
const MAXIMUM_MESH_VERTEX_COUNT = 1 << 16;

const conversionFloat = new Float32Array(1);
const conversionInteger = new Int32Array(conversionFloat.buffer);

/**
 * Converts float16 bits to a number. Exact port of the viewers' _planarH2F.
 * @param {number} halfBits Unsigned 16-bit float16 bit pattern.
 * @return {number}
 */
export function halfToFloat(halfBits) {
  const sign = (halfBits & 0x8000) << 16;
  const exponent = (halfBits >> 10) & 0x1f;
  const mantissa = halfBits & 0x03ff;
  if (exponent === 0) {
    if (mantissa === 0) return sign ? -0.0 : 0.0;
    return ((halfBits & 0x8000) ? -1.0 : 1.0) * Math.pow(2, -14) *
        (mantissa / 1024.0);
  }
  if (exponent === 31) return mantissa ? NaN : (sign ? -Infinity : Infinity);
  conversionInteger[0] = sign | ((exponent + 112) << 23) | (mantissa << 13);
  return conversionFloat[0];
}

/**
 * Converts an array of float16 bit patterns to float32 values.
 * @param {!Uint16Array} halfBits
 * @return {!Float32Array}
 */
export function halfArrayToFloat32(halfBits) {
  const values = new Float32Array(halfBits.length);
  for (let index = 0; index < halfBits.length; index++) {
    values[index] = halfToFloat(halfBits[index]);
  }
  return values;
}

/**
 * Throws unless `block` is a Uint8Array of exactly `expectedLength` bytes.
 * @param {*} block
 * @param {number} expectedLength
 * @param {string} description
 */
function requireBlockLength(block, expectedLength, description) {
  if (!(block instanceof Uint8Array)) {
    throw new TypeError(`${description}: expected a Uint8Array`);
  }
  if (block.length !== expectedLength) {
    throw new Error(`${description}: expected ${expectedLength} bytes, got ` +
                    `${block.length}`);
  }
}

/**
 * Decodes a planar point block.
 * @param {!Uint8Array} block Exactly 9 * pointCount bytes.
 * @param {number} pointCount
 * @return {{positions: !Uint16Array, colors: !Uint8Array}} Interleaved xyz
 *     float16 bit patterns and interleaved rgb bytes, 3 values per point.
 */
export function decodePointBlock(block, pointCount) {
  requireBlockLength(block, pointCount * BYTES_PER_POINT, 'Point block');
  const positions = new Uint16Array(3 * pointCount);
  const colors = new Uint8Array(3 * pointCount);
  const yHighPlane = pointCount;
  const zHighPlane = 2 * pointCount;
  const xLowPlane = 3 * pointCount;
  const yLowPlane = 4 * pointCount;
  const zLowPlane = 5 * pointCount;
  const redPlane = 6 * pointCount;
  const greenPlane = 7 * pointCount;
  const bluePlane = 8 * pointCount;
  let x = 0, y = 0, z = 0, red = 0, green = 0, blue = 0;
  for (let pointIndex = 0; pointIndex < pointCount; pointIndex++) {
    x = (x + ((block[pointIndex] << 8) | block[xLowPlane + pointIndex])) &
        0xffff;
    y = (y + ((block[yHighPlane + pointIndex] << 8) |
              block[yLowPlane + pointIndex])) &
        0xffff;
    z = (z + ((block[zHighPlane + pointIndex] << 8) |
              block[zLowPlane + pointIndex])) &
        0xffff;
    red = (red + block[redPlane + pointIndex]) & 0xff;
    green = (green + block[greenPlane + pointIndex]) & 0xff;
    blue = (blue + block[bluePlane + pointIndex]) & 0xff;
    const offset = 3 * pointIndex;
    positions[offset] = x;
    positions[offset + 1] = y;
    positions[offset + 2] = z;
    colors[offset] = red;
    colors[offset + 1] = green;
    colors[offset + 2] = blue;
  }
  return {positions, colors};
}

/**
 * Decodes three planar delta-coded uint16 channels (hi planes, then lo planes).
 * @param {!Uint8Array} block Exactly 6 * count bytes.
 * @param {number} count Number of 3-channel elements.
 * @param {string} description
 * @return {!Uint16Array} Interleaved values, 3 per element.
 */
function decodePlanarUint16Triplets(block, count, description) {
  requireBlockLength(block, 6 * count, description);
  const values = new Uint16Array(3 * count);
  const secondHighPlane = count;
  const thirdHighPlane = 2 * count;
  const firstLowPlane = 3 * count;
  const secondLowPlane = 4 * count;
  const thirdLowPlane = 5 * count;
  let first = 0, second = 0, third = 0;
  for (let elementIndex = 0; elementIndex < count; elementIndex++) {
    first = (first + ((block[elementIndex] << 8) |
                      block[firstLowPlane + elementIndex])) &
        0xffff;
    second = (second + ((block[secondHighPlane + elementIndex] << 8) |
                        block[secondLowPlane + elementIndex])) &
        0xffff;
    third = (third + ((block[thirdHighPlane + elementIndex] << 8) |
                      block[thirdLowPlane + elementIndex])) &
        0xffff;
    const offset = 3 * elementIndex;
    values[offset] = first;
    values[offset + 1] = second;
    values[offset + 2] = third;
  }
  return values;
}

/**
 * Decodes planar mesh vertex positions.
 * @param {!Uint8Array} block Exactly 6 * vertexCount bytes.
 * @param {number} vertexCount
 * @return {!Uint16Array} Interleaved xyz float16 bit patterns.
 */
export function decodeMeshVertexPositions(block, vertexCount) {
  return decodePlanarUint16Triplets(block, vertexCount, 'Mesh vertex block');
}

/**
 * Decodes planar delta-coded mesh vertex colours.
 * @param {!Uint8Array} block Exactly 3 * vertexCount bytes.
 * @param {number} vertexCount
 * @return {!Uint8Array} Interleaved rgb bytes.
 */
export function decodeMeshVertexColors(block, vertexCount) {
  requireBlockLength(block, BYTES_PER_MESH_COLOR * vertexCount,
                     'Mesh colour block');
  const colors = new Uint8Array(3 * vertexCount);
  const greenPlane = vertexCount;
  const bluePlane = 2 * vertexCount;
  let red = 0, green = 0, blue = 0;
  for (let vertexIndex = 0; vertexIndex < vertexCount; vertexIndex++) {
    red = (red + block[vertexIndex]) & 0xff;
    green = (green + block[greenPlane + vertexIndex]) & 0xff;
    blue = (blue + block[bluePlane + vertexIndex]) & 0xff;
    const offset = 3 * vertexIndex;
    colors[offset] = red;
    colors[offset + 1] = green;
    colors[offset + 2] = blue;
  }
  return colors;
}

/**
 * Decodes planar triangle indices and checks that they are in range.
 * @param {!Uint8Array} block Exactly 6 * triangleCount bytes.
 * @param {number} triangleCount
 * @param {number} vertexCount
 * @return {!Uint16Array} Three vertex indices per triangle.
 */
export function decodeMeshTriangles(block, triangleCount, vertexCount) {
  const triangles =
      decodePlanarUint16Triplets(block, triangleCount, 'Mesh index block');
  let largestIndex = -1;
  for (let index = 0; index < triangles.length; index++) {
    if (triangles[index] > largestIndex) largestIndex = triangles[index];
  }
  if (largestIndex >= vertexCount) {
    throw new Error(`Mesh index ${largestIndex} out of range for ` +
                    `${vertexCount} vertices`);
  }
  return triangles;
}

/**
 * Computes area-weighted vertex normals quantized to int8, exactly as the
 * supplementary viewers do (unreferenced vertices get a zero normal).
 * @param {!Float32Array} positions Interleaved xyz, 3 per vertex.
 * @param {!Uint16Array} triangles Three vertex indices per triangle.
 * @param {number} vertexCount
 * @return {!Int8Array} Interleaved normals scaled to [-127, 127].
 */
export function computeVertexNormals(positions, triangles, vertexCount) {
  if (positions.length !== 3 * vertexCount) {
    throw new Error(`Expected ${3 * vertexCount} position values, got ` +
                    `${positions.length}`);
  }
  const accumulated = new Float32Array(3 * vertexCount);
  for (let triangleOffset = 0; triangleOffset < triangles.length;
       triangleOffset += 3) {
    const a = 3 * triangles[triangleOffset];
    const b = 3 * triangles[triangleOffset + 1];
    const c = 3 * triangles[triangleOffset + 2];
    const ux = positions[b] - positions[a];
    const uy = positions[b + 1] - positions[a + 1];
    const uz = positions[b + 2] - positions[a + 2];
    const wx = positions[c] - positions[a];
    const wy = positions[c + 1] - positions[a + 1];
    const wz = positions[c + 2] - positions[a + 2];
    const nx = uy * wz - uz * wy;
    const ny = uz * wx - ux * wz;
    const nz = ux * wy - uy * wx;
    accumulated[a] += nx;
    accumulated[a + 1] += ny;
    accumulated[a + 2] += nz;
    accumulated[b] += nx;
    accumulated[b + 1] += ny;
    accumulated[b + 2] += nz;
    accumulated[c] += nx;
    accumulated[c + 1] += ny;
    accumulated[c + 2] += nz;
  }
  const normals = new Int8Array(3 * vertexCount);
  for (let offset = 0; offset < accumulated.length; offset += 3) {
    const nx = accumulated[offset];
    const ny = accumulated[offset + 1];
    const nz = accumulated[offset + 2];
    const scale = 127.0 / (Math.hypot(nx, ny, nz) || 1.0);
    normals[offset] = Math.round(nx * scale);
    normals[offset + 1] = Math.round(ny * scale);
    normals[offset + 2] = Math.round(nz * scale);
  }
  return normals;
}

/**
 * Validates the 8-byte container prefix and returns the header byte length.
 * @param {!Uint8Array} prefix
 * @return {number}
 */
export function readContainerPrefix(prefix) {
  requireBlockLength(prefix, CONTAINER_PREFIX_BYTE_LENGTH, 'Container prefix');
  const magic = String.fromCharCode(prefix[0], prefix[1], prefix[2], prefix[3]);
  if (magic !== CONTAINER_MAGIC) {
    throw new Error(`Bad container magic ${JSON.stringify(magic)}`);
  }
  const headerByteLength =
      new DataView(prefix.buffer, prefix.byteOffset, prefix.byteLength)
          .getUint32(4, /* littleEndian= */ true);
  if (headerByteLength === 0 ||
      headerByteLength > MAXIMUM_HEADER_BYTE_LENGTH) {
    throw new Error(`Implausible container header length ${headerByteLength}`);
  }
  return headerByteLength;
}

/**
 * @param {*} value
 * @return {boolean}
 */
function isNonNegativeInteger(value) {
  return Number.isInteger(value) && value >= 0;
}

/**
 * @param {*} value
 * @return {boolean}
 */
function isPositiveFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/**
 * @param {*} value
 * @param {number} length
 * @return {boolean}
 */
function isFiniteNumberArray(value, length) {
  return Array.isArray(value) && value.length === length &&
      value.every((entry) => typeof entry === 'number' &&
                             Number.isFinite(entry));
}

/**
 * Parses and strictly validates the container's JSON header.
 * @param {!Uint8Array} headerBytes
 * @return {!Object} The header object as written by the converter.
 */
export function parseContainerHeader(headerBytes) {
  const header =
      JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(headerBytes));
  const problems = [];
  if (header.format !== CONTAINER_FORMAT) problems.push('format');
  if (header.version !== CONTAINER_VERSION) problems.push('version');
  if (!Number.isInteger(header.frame_count) || header.frame_count <= 0) {
    problems.push('frame_count');
  }
  if (!isPositiveFiniteNumber(header.frames_per_second)) {
    problems.push('frames_per_second');
  }
  if (typeof header.has_meshes !== 'boolean') problems.push('has_meshes');
  const camera = header.camera;
  if (!camera || !isFiniteNumberArray(camera.position, 3) ||
      !Array.isArray(camera.rotation) || camera.rotation.length !== 3 ||
      !camera.rotation.every((row) => isFiniteNumberArray(row, 3)) ||
      !isPositiveFiniteNumber(camera.focal_length_x) ||
      !isPositiveFiniteNumber(camera.focal_length_y) ||
      !isPositiveFiniteNumber(camera.reference_width) ||
      !isPositiveFiniteNumber(camera.reference_height) ||
      !isPositiveFiniteNumber(camera.orbit_radius)) {
    problems.push('camera');
  }
  if (!Array.isArray(header.frames) ||
      header.frames.length !== header.frame_count) {
    problems.push('frames');
  } else {
    header.frames.forEach((frame, frameIndex) => {
      if (!isNonNegativeInteger(frame.point_count) ||
          !isNonNegativeInteger(frame.mesh_vertex_count) ||
          !isNonNegativeInteger(frame.mesh_triangle_count) ||
          frame.mesh_vertex_count > MAXIMUM_MESH_VERTEX_COUNT ||
          (!header.has_meshes &&
           (frame.mesh_vertex_count || frame.mesh_triangle_count))) {
        problems.push(`frames[${frameIndex}]`);
      }
    });
  }
  if (problems.length) {
    throw new Error(`Invalid container header: ${problems.join(', ')}`);
  }
  return header;
}

/**
 * Returns the byte lengths of one frame's blocks, in stream order.
 * @param {!Object} frameHeader One entry of header.frames.
 * @param {boolean} hasMeshes
 * @return {{points: number, meshVertices: number, meshColors: number,
 *     meshTriangles: number}}
 */
export function frameBlockByteLengths(frameHeader, hasMeshes) {
  return {
    points: frameHeader.point_count * BYTES_PER_POINT,
    meshVertices:
        hasMeshes ? frameHeader.mesh_vertex_count * BYTES_PER_MESH_VERTEX : 0,
    meshColors:
        hasMeshes ? frameHeader.mesh_vertex_count * BYTES_PER_MESH_COLOR : 0,
    meshTriangles: hasMeshes ?
        frameHeader.mesh_triangle_count * BYTES_PER_MESH_TRIANGLE :
        0,
  };
}
