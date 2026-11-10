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
 * @fileoverview Module worker that streams one 4RW1 scene container, decodes
 * every frame as soon as its bytes arrive and transfers the typed arrays to the
 * main thread.
 *
 * Messages to the main thread:
 *   {type: 'header', header, transferredBytes}
 *   {type: 'frame', frameIndex, points: {positions, colors},
 *    mesh: null | {positions, colors, normals, triangles}, transferredBytes}
 *   {type: 'done', transferredBytes}
 *   {type: 'error', message}
 */

import {
  CONTAINER_MAGIC,
  CONTAINER_PREFIX_BYTE_LENGTH,
  computeVertexNormals,
  decodeMeshTriangles,
  decodeMeshVertexColors,
  decodeMeshVertexPositions,
  decodePointBlock,
  frameBlockByteLengths,
  halfArrayToFloat32,
  parseContainerHeader,
  readContainerPrefix,
} from './planar_decoder.js';
import {openDecodedBody} from './response_decoding.js';

const CONTAINER_SIGNATURE =
    Array.from(CONTAINER_MAGIC, (character) => character.charCodeAt(0));

/** Reads exact byte counts from a stream of arbitrarily sized chunks. */
class ExactByteReader {
  /** @param {!ReadableStream<!Uint8Array>} stream */
  constructor(stream) {
    this.reader = stream.getReader();
    /** @type {!Array<!Uint8Array>} */
    this.chunks = [];
    this.headOffset = 0;
    this.bufferedLength = 0;
  }

  /**
   * Resolves with exactly `byteLength` bytes; throws if the stream ends first.
   * @param {number} byteLength
   * @return {!Promise<!Uint8Array>}
   */
  async read(byteLength) {
    if (byteLength === 0) return new Uint8Array(0);
    while (this.bufferedLength < byteLength) {
      const {done, value} = await this.reader.read();
      if (done) {
        throw new Error(`Scene stream truncated: needed ${byteLength} bytes, ` +
                        `only ${this.bufferedLength} left`);
      }
      if (value.byteLength) {
        this.chunks.push(value);
        this.bufferedLength += value.byteLength;
      }
    }
    const head = this.chunks[0];
    if (head.byteLength - this.headOffset >= byteLength) {
      const view = head.subarray(this.headOffset, this.headOffset + byteLength);
      this.consume(byteLength);
      return view;
    }
    const bytes = new Uint8Array(byteLength);
    let written = 0;
    while (written < byteLength) {
      const chunk = this.chunks[0];
      const taken = Math.min(chunk.byteLength - this.headOffset,
                             byteLength - written);
      bytes.set(chunk.subarray(this.headOffset, this.headOffset + taken),
                written);
      written += taken;
      this.consume(taken);
    }
    return bytes;
  }

  /**
   * Drops `byteLength` bytes from the front of the head chunk.
   * @param {number} byteLength
   */
  consume(byteLength) {
    this.headOffset += byteLength;
    this.bufferedLength -= byteLength;
    if (this.headOffset === this.chunks[0].byteLength) {
      this.chunks.shift();
      this.headOffset = 0;
    }
  }

  /** Throws if any byte remains after the last frame. */
  async assertEnd() {
    if (this.bufferedLength) {
      throw new Error(`Scene stream has ${this.bufferedLength} trailing bytes`);
    }
    for (;;) {
      const {done, value} = await this.reader.read();
      if (done) return;
      if (value.byteLength) {
        throw new Error(`Scene stream has trailing bytes`);
      }
    }
  }
}

/**
 * Streams, decodes and posts one scene.
 * @param {string} url Absolute URL of the container.
 */
async function decodeScene(url) {
  let transferredBytes = 0;
  const response = await fetch(url);
  const stream = await openDecodedBody(
      response, CONTAINER_SIGNATURE,
      (byteCount) => { transferredBytes += byteCount; });
  const reader = new ExactByteReader(stream);
  const headerByteLength =
      readContainerPrefix(await reader.read(CONTAINER_PREFIX_BYTE_LENGTH));
  const header = parseContainerHeader(await reader.read(headerByteLength));
  self.postMessage({type: 'header', header, transferredBytes});

  for (let frameIndex = 0; frameIndex < header.frame_count; frameIndex++) {
    const frameHeader = header.frames[frameIndex];
    const lengths = frameBlockByteLengths(frameHeader, header.has_meshes);
    const points = decodePointBlock(await reader.read(lengths.points),
                                    frameHeader.point_count);
    const transfer = [points.positions.buffer, points.colors.buffer];
    let mesh = null;
    if (header.has_meshes) {
      const vertexCount = frameHeader.mesh_vertex_count;
      const triangleCount = frameHeader.mesh_triangle_count;
      const positions = decodeMeshVertexPositions(
          await reader.read(lengths.meshVertices), vertexCount);
      const colors = decodeMeshVertexColors(
          await reader.read(lengths.meshColors), vertexCount);
      const triangles = decodeMeshTriangles(
          await reader.read(lengths.meshTriangles), triangleCount, vertexCount);
      if (triangleCount > 0) {
        const normals = computeVertexNormals(halfArrayToFloat32(positions),
                                             triangles, vertexCount);
        mesh = {positions, colors, normals, triangles};
        transfer.push(positions.buffer, colors.buffer, normals.buffer,
                      triangles.buffer);
      }
    }
    self.postMessage({type: 'frame', frameIndex, points, mesh, transferredBytes},
                     transfer);
  }
  await reader.assertEnd();
  self.postMessage({type: 'done', transferredBytes});
}

self.addEventListener('message', (event) => {
  const {url} = event.data;
  if (typeof url !== 'string') {
    throw new TypeError(`Scene decoder expected a URL, got ${typeof url}`);
  }
  decodeScene(url).catch((error) => {
    self.postMessage({type: 'error', message: `${url}: ${error.message}`});
    throw error;
  });
});
