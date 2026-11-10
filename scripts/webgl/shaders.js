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
 * @fileoverview GLSL ES 3.00 programs for the 4D viewers.
 *
 * Points are discs of a fixed on-screen size (the originals' default "Same 2D
 * scale" mode) whose alpha falls off like their Gaussian splats; with
 * alpha-to-coverage on a multisampled canvas the soft edge needs no depth
 * sorting. The mesh shading is a verbatim port of the supplementary viewers'
 * two-light + rim shader.
 */

export const POINT_VERTEX_SHADER = `#version 300 es
precision highp float;
layout(location = 0) in vec3 a_position;
layout(location = 1) in vec3 a_color;
uniform mat4 u_projection;
uniform mat4 u_view;
uniform float u_point_diameter_pixels;
uniform float u_maximum_point_size;
out vec3 v_color;
void main() {
  vec4 camera_position = u_view * vec4(a_position, 1.0);
  if (camera_position.z <= 0.05) {
    gl_Position = vec4(0.0, 0.0, 2.0, 1.0);
    gl_PointSize = 0.0;
    return;
  }
  gl_Position = u_projection * camera_position;
  gl_PointSize = clamp(u_point_diameter_pixels, 1.0, u_maximum_point_size);
  v_color = a_color;
}`;

export const POINT_FRAGMENT_SHADER = `#version 300 es
precision mediump float;
in vec3 v_color;
uniform float u_edge_falloff;
uniform bool u_hard_edge;
out vec4 fragment_color;
void main() {
  vec2 offset = gl_PointCoord * 2.0 - 1.0;
  float radius_squared = dot(offset, offset);
  if (u_hard_edge) {
    if (radius_squared > 0.64) discard;
    fragment_color = vec4(v_color, 1.0);
    return;
  }
  float alpha = radius_squared > 1.0 ? 0.0 : exp(-u_edge_falloff * radius_squared);
  fragment_color = vec4(v_color, alpha);
}`;

export const MESH_VERTEX_SHADER = `#version 300 es
precision highp float;
layout(location = 0) in vec3 a_position;
layout(location = 1) in vec3 a_normal;
layout(location = 2) in vec3 a_color;
uniform mat4 u_projection;
uniform mat4 u_view;
out vec3 v_color;
out vec3 v_normal_camera;
out vec3 v_position_camera;
void main() {
  vec4 camera_position = u_view * vec4(a_position, 1.0);
  gl_Position = u_projection * camera_position;
  v_color = a_color;
  v_normal_camera = mat3(u_view) * a_normal;
  v_position_camera = camera_position.xyz;
}`;

export const MESH_FRAGMENT_SHADER = `#version 300 es
precision highp float;
in vec3 v_color;
in vec3 v_normal_camera;
in vec3 v_position_camera;
uniform float u_opacity;
uniform vec3 u_background_color;
out vec4 fragment_color;
void main() {
  vec3 face_normal = normalize(cross(dFdx(v_position_camera), dFdy(v_position_camera)));
  if (face_normal.z > 0.0) face_normal = -face_normal;
  vec3 vertex_normal = normalize(v_normal_camera);
  if (vertex_normal.z > 0.0) vertex_normal = -vertex_normal;
  vec3 normal = normalize(mix(vertex_normal, face_normal, 0.32));
  vec3 light_one = normalize(vec3(-0.35, -0.45, -0.82));
  vec3 light_two = normalize(vec3(0.45, 0.25, -0.85));
  float diffuse_one = max(dot(normal, light_one), 0.0);
  float diffuse_two = max(dot(normal, light_two), 0.0);
  float rim = pow(1.0 - max(-normal.z, 0.0), 2.2) * 0.18;
  float shade = clamp(0.46 + 0.44 * diffuse_one + 0.16 * diffuse_two + rim, 0.35, 1.12);
  vec3 lit = clamp(v_color * shade, 0.0, 1.0);
  fragment_color = vec4(mix(u_background_color, lit, u_opacity), 1.0);
}`;

/**
 * Compiles and links a program; throws with the driver log on failure.
 * @param {!WebGL2RenderingContext} gl
 * @param {string} vertexSource
 * @param {string} fragmentSource
 * @param {string} name Used in error messages.
 * @return {!WebGLProgram}
 */
export function createProgram(gl, vertexSource, fragmentSource, name) {
  const compile = (type, source) => {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS) &&
        !gl.isContextLost()) {
      throw new Error(`${name} shader failed to compile: ` +
                      `${gl.getShaderInfoLog(shader)}`);
    }
    return shader;
  };
  const program = gl.createProgram();
  const vertexShader = compile(gl.VERTEX_SHADER, vertexSource);
  const fragmentShader = compile(gl.FRAGMENT_SHADER, fragmentSource);
  gl.attachShader(program, vertexShader);
  gl.attachShader(program, fragmentShader);
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS) && !gl.isContextLost()) {
    throw new Error(`${name} program failed to link: ` +
                    `${gl.getProgramInfoLog(program)}`);
  }
  gl.deleteShader(vertexShader);
  gl.deleteShader(fragmentShader);
  return program;
}

/**
 * Looks up uniform locations; throws if any is missing (catches typos).
 * @param {!WebGL2RenderingContext} gl
 * @param {!WebGLProgram} program
 * @param {!Array<string>} names
 * @return {!Object<string, !WebGLUniformLocation>}
 */
export function getUniformLocations(gl, program, names) {
  const locations = {};
  for (const name of names) {
    const location = gl.getUniformLocation(program, name);
    if (location === null && !gl.isContextLost()) {
      throw new Error(`Uniform ${name} not found`);
    }
    locations[name] = location;
  }
  return locations;
}
