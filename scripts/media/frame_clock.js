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
 * @fileoverview One timeline per demo, shared by its videos, canvases and
 * controls.
 *
 * Video mode: the first video is the master clock. The frame it presents
 * (requestVideoFrameCallback's mediaTime, or currentTime polling where that
 * API is missing) sets the frame index. Follower videos play natively and are
 * re-synced only when they drift: the clips have a single keyframe, so seeking
 * on every frame would decode from the start each time.
 *
 * Timer mode (no video): frames advance at the clip rate, gated by an optional
 * readiness check, like the supplementary sprite player.
 *
 * Both modes hold the last frame for a loop pause before starting over, as in
 * the supplementary material. Playback stops while the demo is off screen or
 * the tab is hidden, and resumes when it comes back.
 *
 * Events: 'frame' (detail {frameIndex}) and 'playstate' (detail {playing}).
 */

/** Followers further than this from the master are re-synced. */
const DRIFT_TOLERANCE_FRAMES = 1.5;

/** Seeks land in the middle of a frame's display interval. */
const SEEK_FRAME_OFFSET = 0.5;

/** Keeps currentTime polling inside the frame it reports. */
const POLLING_EPSILON_FRAMES = 1e-3;

const SUPPORTS_VIDEO_FRAME_CALLBACK =
    'requestVideoFrameCallback' in HTMLVideoElement.prototype;

/** Shared timeline for the media of one demo. */
export class FrameClock extends EventTarget {
  /**
   * @param {{
   *   frameCount: number,
   *   framesPerSecond: number,
   *   loopPauseMilliseconds: number,
   *   isFrameReady: (function(number): boolean|undefined),
   * }} options `isFrameReady(frameIndex)` gates timer mode only.
   */
  constructor({frameCount, framesPerSecond, loopPauseMilliseconds,
               isFrameReady = () => true}) {
    super();
    if (!Number.isInteger(frameCount) || frameCount < 1) {
      throw new RangeError(`Invalid frame count ${frameCount}`);
    }
    if (!(framesPerSecond > 0)) {
      throw new RangeError(`Invalid frame rate ${framesPerSecond}`);
    }
    if (!(loopPauseMilliseconds >= 0)) {
      throw new RangeError(`Invalid loop pause ${loopPauseMilliseconds}`);
    }
    this.frameCount = frameCount;
    this.framesPerSecond = framesPerSecond;
    this.loopPauseMilliseconds = loopPauseMilliseconds;
    this.isFrameReady = isFrameReady;
    /** @type {?HTMLVideoElement} */
    this.master = null;
    /** @type {!Array<!HTMLVideoElement>} */
    this.followers = [];
    this.frameIndex = 0;
    this.wantsToPlay = false;
    this.isElementVisible = true;
    this.inLoopPause = false;
    this.loopPauseTimer = 0;
    this.videoFrameRequest = 0;
    this.animationFrame = 0;
    this.lastAdvanceTime = 0;
    this.destroyed = false;
    /** @type {!Array<{target: !EventTarget, type: string, listener: function(!Event)}>} */
    this.videoListeners = [];
    this.handleDocumentVisibility = () => this.onVisibilityInputsChanged();
    document.addEventListener('visibilitychange', this.handleDocumentVisibility);
  }

  /** @return {number} */
  get lastFrameIndex() {
    return this.frameCount - 1;
  }

  /** @return {boolean} Whether the user wants playback (shown on controls). */
  get isPlaying() {
    return this.wantsToPlay;
  }

  /** @return {boolean} Whether media or the timer should be running now. */
  get isAdvancing() {
    return this.wantsToPlay && this.isElementVisible && !document.hidden &&
        !this.inLoopPause && !this.destroyed;
  }

  /**
   * Drives the clock from `master` and keeps `followers` in step. Passing null
   * switches to timer mode.
   * @param {?HTMLVideoElement} master
   * @param {!Array<!HTMLVideoElement>=} followers
   */
  setVideos(master, followers = []) {
    this.detachVideos();
    this.master = master;
    this.followers = followers;
    if (!master) return;
    this.listen(master, 'ended', () => this.onMasterEnded());
    this.listen(master, 'pause', () => this.onMasterPaused());
    this.requestMasterFrames();
  }

  /** Starts (or resumes) playback; at the last frame it starts over. */
  play() {
    this.wantsToPlay = true;
    this.cancelLoopPause();
    if (this.frameIndex >= this.lastFrameIndex) {
      this.restartFromBeginning();
    } else {
      this.resumeMedia();
    }
    this.dispatchPlayState();
  }

  /** Pauses playback. */
  pause() {
    this.wantsToPlay = false;
    this.cancelLoopPause();
    this.suspendMedia();
    this.dispatchPlayState();
  }

  /** Toggles between play() and pause(). */
  togglePlay() {
    if (this.wantsToPlay) {
      this.pause();
    } else {
      this.play();
    }
  }

  /**
   * Pauses and shows `frameIndex`.
   * @param {number} frameIndex
   */
  seek(frameIndex) {
    if (!Number.isInteger(frameIndex) || frameIndex < 0 ||
        frameIndex > this.lastFrameIndex) {
      throw new RangeError(`Frame ${frameIndex} outside 0..${this.lastFrameIndex}`);
    }
    const wasPlaying = this.wantsToPlay;
    this.wantsToPlay = false;
    this.cancelLoopPause();
    this.suspendMedia();
    if (this.master) {
      this.setVideoTimes((frameIndex + SEEK_FRAME_OFFSET) / this.framesPerSecond);
    }
    this.emitFrame(frameIndex);
    if (wasPlaying) this.dispatchPlayState();
  }

  /**
   * Shows `frameIndex` for `milliseconds`, then plays from the first frame,
   * exactly like the pause at the end of each loop.
   * @param {number} frameIndex
   * @param {number} milliseconds
   */
  holdThenPlay(frameIndex, milliseconds) {
    this.seek(frameIndex);
    this.wantsToPlay = true;
    this.startLoopPause(milliseconds);
    this.dispatchPlayState();
  }

  /**
   * Returns to the first frame after the demo changed its videos' sources,
   * keeping the play/pause state.
   */
  restart() {
    this.cancelLoopPause();
    if (this.master) this.requestMasterFrames();
    this.frameIndex = -1;
    this.emitFrame(0);
    this.resumeMedia();
  }

  /**
   * Pauses while the demo is off screen and resumes when it is back.
   * @param {boolean} isVisible
   */
  setVisible(isVisible) {
    if (this.isElementVisible === isVisible) return;
    this.isElementVisible = isVisible;
    this.onVisibilityInputsChanged();
  }

  /** Stops timers, listeners and media. */
  destroy() {
    this.suspendMedia();
    this.cancelLoopPause();
    this.detachVideos();
    document.removeEventListener('visibilitychange', this.handleDocumentVisibility);
    this.destroyed = true;
  }

  /** Reacts to element or document visibility changes. */
  onVisibilityInputsChanged() {
    if (!this.isElementVisible || document.hidden) {
      // A pending loop pause restarts from the first frame on return.
      this.cancelLoopPause();
      this.suspendMedia();
      return;
    }
    if (!this.wantsToPlay) return;
    if (this.frameIndex >= this.lastFrameIndex) {
      this.restartFromBeginning();
    } else {
      this.resumeMedia();
    }
  }

  /**
   * @param {!EventTarget} target
   * @param {string} type
   * @param {function(!Event)} listener
   */
  listen(target, type, listener) {
    target.addEventListener(type, listener);
    this.videoListeners.push({target, type, listener});
  }

  /** Removes video listeners and frame callbacks. */
  detachVideos() {
    for (const {target, type, listener} of this.videoListeners) {
      target.removeEventListener(type, listener);
    }
    this.videoListeners = [];
    this.cancelMasterFrames();
    this.stopAnimationLoop();
    this.master = null;
    this.followers = [];
  }

  /** Registers for the master's presented frames (re-registers if needed). */
  requestMasterFrames() {
    this.cancelMasterFrames();
    if (!SUPPORTS_VIDEO_FRAME_CALLBACK) return;
    const master = this.master;
    const onVideoFrame = (now, metadata) => {
      if (this.master !== master) return;
      this.videoFrameRequest = master.requestVideoFrameCallback(onVideoFrame);
      // While paused the last seek() is authoritative; late callbacks from
      // earlier seeks would otherwise flicker the canvas back.
      if (this.isAdvancing) {
        this.followMaster(Math.round(metadata.mediaTime * this.framesPerSecond));
      }
    };
    this.videoFrameRequest = master.requestVideoFrameCallback(onVideoFrame);
  }

  /** Cancels a pending requestVideoFrameCallback. */
  cancelMasterFrames() {
    if (this.videoFrameRequest && this.master) {
      this.master.cancelVideoFrameCallback(this.videoFrameRequest);
    }
    this.videoFrameRequest = 0;
  }

  /**
   * Adopts the master's frame and corrects follower drift.
   * @param {number} frameIndex
   */
  followMaster(frameIndex) {
    this.emitFrame(Math.max(0, Math.min(this.lastFrameIndex, frameIndex)));
    const masterTime = this.master.currentTime;
    for (const follower of this.followers) {
      if (follower.readyState < HTMLMediaElement.HAVE_METADATA ||
          follower.seeking) {
        continue;
      }
      const driftFrames =
          Math.abs(follower.currentTime - masterTime) * this.framesPerSecond;
      if (driftFrames > DRIFT_TOLERANCE_FRAMES) follower.currentTime = masterTime;
      if (follower.paused && !follower.ended) this.playVideo(follower);
    }
  }

  /** The master reached its end: hold the last frame, then loop. */
  onMasterEnded() {
    this.emitFrame(this.lastFrameIndex);
    for (const follower of this.followers) follower.pause();
    if (this.wantsToPlay && this.isElementVisible && !document.hidden) {
      this.startLoopPause(this.loopPauseMilliseconds);
    }
  }

  /** A pause we did not ask for (media keys, system policy) stops the demo. */
  onMasterPaused() {
    if (this.master.ended || !this.isAdvancing) return;
    this.wantsToPlay = false;
    this.suspendMedia();
    this.dispatchPlayState();
  }

  /**
   * @param {number} milliseconds
   */
  startLoopPause(milliseconds) {
    this.cancelLoopPause();
    this.suspendMedia();
    this.inLoopPause = true;
    this.loopPauseTimer = setTimeout(() => {
      this.loopPauseTimer = 0;
      this.inLoopPause = false;
      if (this.wantsToPlay) this.restartFromBeginning();
    }, milliseconds);
  }

  /** Clears a pending loop pause. */
  cancelLoopPause() {
    clearTimeout(this.loopPauseTimer);
    this.loopPauseTimer = 0;
    this.inLoopPause = false;
  }

  /** Jumps to frame 0 and continues if playback is wanted. */
  restartFromBeginning() {
    this.cancelLoopPause();
    if (this.master) this.setVideoTimes(0);
    this.emitFrame(0);
    this.resumeMedia();
  }

  /**
   * @param {number} seconds
   */
  setVideoTimes(seconds) {
    this.master.currentTime = seconds;
    for (const follower of this.followers) follower.currentTime = seconds;
  }

  /** Starts the media or timer if playback should be running. */
  resumeMedia() {
    if (!this.isAdvancing) return;
    if (this.master) {
      // play() on an ended element starts over from 0, per the media spec.
      this.playVideo(this.master);
      for (const follower of this.followers) this.playVideo(follower);
      if (!SUPPORTS_VIDEO_FRAME_CALLBACK) this.startPolling();
    } else {
      this.startTimer();
    }
  }

  /** Pauses the media and stops the timer. */
  suspendMedia() {
    if (this.master) {
      this.master.pause();
      for (const follower of this.followers) follower.pause();
    }
    this.stopAnimationLoop();
  }

  /**
   * @param {!HTMLVideoElement} video
   */
  playVideo(video) {
    video.play().catch((error) => {
      // A later pause() or source change superseded this play(); that later
      // call already decided the state.
      if (error.name === 'AbortError') return;
      if (error.name === 'NotAllowedError') {
        // Autoplay is blocked (for example in low-power mode): show the
        // paused state so that one tap on play starts playback.
        if (this.wantsToPlay) {
          this.wantsToPlay = false;
          this.cancelLoopPause();
          this.suspendMedia();
          this.dispatchPlayState();
        }
        return;
      }
      throw error;
    });
  }

  /** Fallback for browsers without requestVideoFrameCallback. */
  startPolling() {
    if (this.animationFrame) return;
    const poll = () => {
      this.animationFrame = 0;
      if (!this.isAdvancing || !this.master) return;
      if (!this.master.paused) {
        this.followMaster(Math.floor(
            this.master.currentTime * this.framesPerSecond +
            POLLING_EPSILON_FRAMES));
      }
      this.animationFrame = requestAnimationFrame(poll);
    };
    this.animationFrame = requestAnimationFrame(poll);
  }

  /** Timer mode: one frame per interval, waiting for isFrameReady. */
  startTimer() {
    if (this.animationFrame) return;
    const interval = 1000 / this.framesPerSecond;
    this.lastAdvanceTime = performance.now();
    const tick = (now) => {
      this.animationFrame = 0;
      if (!this.isAdvancing) return;
      if (now - this.lastAdvanceTime >= interval) {
        if (this.frameIndex >= this.lastFrameIndex) {
          this.startLoopPause(this.loopPauseMilliseconds);
          return;
        }
        if (this.isFrameReady(this.frameIndex + 1)) {
          this.emitFrame(this.frameIndex + 1);
          this.lastAdvanceTime = now;
        }
      }
      this.animationFrame = requestAnimationFrame(tick);
    };
    this.animationFrame = requestAnimationFrame(tick);
  }

  /** Cancels the polling or timer loop. */
  stopAnimationLoop() {
    cancelAnimationFrame(this.animationFrame);
    this.animationFrame = 0;
  }

  /**
   * @param {number} frameIndex
   */
  emitFrame(frameIndex) {
    if (frameIndex === this.frameIndex) return;
    this.frameIndex = frameIndex;
    this.dispatchEvent(new CustomEvent('frame', {detail: {frameIndex}}));
  }

  /** Tells the controls whether playback is wanted. */
  dispatchPlayState() {
    this.dispatchEvent(
        new CustomEvent('playstate', {detail: {playing: this.wantsToPlay}}));
  }
}
