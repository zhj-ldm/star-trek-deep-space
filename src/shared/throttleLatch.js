// W/S 档位输入：单击跳一档并锁存；按住 0.4 s 后连发，每 0.15 s 一档。
// 纯逻辑，时间由外部注入，便于验收脚本回放。
export class ThrottleLatch {
  constructor(cfg) {
    this.cfg = cfg.input;
    this.held = { up: false, down: false }; // up=W, down=S
    this.heldTime = 0;
    this.repeatTimer = 0;
    this.repeating = false;
    this.steps = 0; // 累计跳档次数（调试用）
  }

  /** 按下（浏览器 keydown 自动重复需在调用方过滤：仅 !event.repeat 时调用） */
  keyDown(dir) { // dir: +1 (W) / -1 (S)
    if (dir > 0) {
      if (this.held.up) return 0;
      this.held.up = true;
    } else {
      if (this.held.down) return 0;
      this.held.down = true;
    }
    this.heldTime = 0;
    this.repeatTimer = 0;
    this.repeating = false;
    this.steps++;
    return dir; // 立即跳一档
  }

  keyUp(dir) {
    if (dir > 0) this.held.up = false; else this.held.down = false;
    if (!this.held.up && !this.held.down) {
      this.heldTime = 0;
      this.repeatTimer = 0;
      this.repeating = false;
    }
  }

  /** 返回本帧需要跳档的总量（正=升档，负=降档） */
  update(dt) {
    let dir = 0;
    if (this.held.up && !this.held.down) dir = +1;
    else if (this.held.down && !this.held.up) dir = -1;
    if (dir === 0) return 0;

    this.heldTime += dt;
    let delta = 0;
    if (!this.repeating) {
      if (this.heldTime >= this.cfg.throttleRepeatDelay_s) {
        this.repeating = true;
        this.repeatTimer = this.heldTime - this.cfg.throttleRepeatDelay_s;
      }
    }
    if (this.repeating) {
      this.repeatTimer += dt;
      while (this.repeatTimer >= this.cfg.throttleRepeatInterval_s) {
        this.repeatTimer -= this.cfg.throttleRepeatInterval_s;
        delta += dir;
      }
    }
    this.steps += Math.abs(delta);
    return delta;
  }
}
