export type Point = { x: number; y: number };
type Rect = { left: number; top: number; width: number; height: number };

/**
 * 将视频原始宽高按 CSS object-fit 映射到浏览器客户区，与 PointerEvent.clientX/Y 同坐标系。
 * 播放器按中心对齐：cover 会裁掉左右或上下，完整画面的起点可能在元素外；
 * contain 则会留黑边。缺少视频元数据时不猜测尺寸，避免连接初期误点。
 */
export function contentRect(box: Rect, width: number, height: number, fit: string): Rect | undefined {
  if (!(width > 0 && height > 0 && box.width > 0 && box.height > 0)) return;
  if (fit === 'fill') return box;
  const sx = box.width / width, sy = box.height / height;
  const scale = fit === 'cover' ? Math.max(sx, sy) : fit === 'none' ? 1
    : Math.min(sx, sy, fit === 'scale-down' ? 1 : Infinity);
  return {
    left: box.left + (box.width - width * scale) / 2,
    top: box.top + (box.height - height * scale) / 2,
    width: width * scale, height: height * scale,
  };
}

export function videoUV(rect: Rect, point: Point) {
  // UE 使用完整画面的比例重新投影，不要求推流分辨率与本地视口相同。黑边不吸附到最近的边缘。
  const u = (point.x - rect.left) / rect.width;
  const v = (point.y - rect.top) / rect.height;
  return u >= 0 && v >= 0 && u <= 1 && v <= 1 ? { u, v } : undefined;
}

const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
type Contact = { point: Point; time: number; kind: string };

export class DoubleTap {
  private down?: Contact;
  private last?: Contact;

  cancel() { this.down = this.last = undefined; }

  begin(point: Point, kind: string, time: number) {
    this.down = { point, kind, time };
  }

  // 轻点时忽略抖动；确认拖动后把起点到当前位置的完整位移一次交给 UE，避免丢掉前几像素。
  dragOrigin(point: Point, previous: Point) {
    if (!this.down) return previous;
    const { point: start, kind } = this.down;
    if (distance(start, point) <= (kind === 'mouse' ? 4 : 10)) return;
    this.cancel();
    return start;
  }

  end(point: Point, time: number) {
    // 释放才算一次点击。手指允许更大的落点误差，拖动、长按、切换输入设备不能拼成双击。
    const down = this.down, last = this.last;
    this.cancel();
    if (!down || time - down.time > 300 || distance(down.point, point) > (down.kind === 'mouse' ? 4 : 10)) return false;
    if (last && last.kind === down.kind && time - last.time <= 320 &&
        distance(last.point, point) <= (down.kind === 'mouse' ? 8 : 24)) return true;
    this.last = { point, kind: down.kind, time };
    return false;
  }
}

export type Command =
  | { type: 'camera.rotate' | 'camera.pan'; payload: { deltaX: number; deltaY: number } }
  | { type: 'camera.zoom'; payload: { steps: number } }
  | { type: 'camera.focus'; payload: { u: number; v: number } }
  | { type: 'camera.reset'; payload: Record<string, never> }
  | { type: 'view.set'; payload: { viewId: string } }
  | { type: 'scene.set'; payload: { sceneId: string } };

/**
 * 队列只保存尚未发出的相对输入，不记录 UE 的当前倍率、臂长或剩余缩放范围。
 * 只合并相邻同类操作。反向缩放不能直接相抵，因为 UE 在边界处可能只执行了前一段的部分步数。
 */
export class CommandQueue {
  private commands: Command[] = [];
  get length() { return this.commands.length; }

  push(command: Command) {
    const tail = this.commands.at(-1);
    if (command.type === 'camera.zoom' && tail?.type === 'camera.zoom' && command.payload.steps * tail.payload.steps > 0) {
      tail.payload.steps += command.payload.steps;
    } else if ((command.type === 'camera.pan' || command.type === 'camera.rotate') && tail?.type === command.type) {
      tail.payload.deltaX += command.payload.deltaX;
      tail.payload.deltaY += command.payload.deltaY;
    } else {
      this.commands.push(command);
    }
  }

  take(): Command | undefined {
    const head = this.commands[0];
    // v1 规定单包最多 4 步。只扣掉本次要发的步数，剩余量留在队首继续发送。
    if (head?.type === 'camera.zoom' && Math.abs(head.payload.steps) > 4) {
      const steps = Math.sign(head.payload.steps) * 4;
      head.payload.steps -= steps;
      return { type: head.type, payload: { steps } };
    }
    if (head?.type === 'camera.pan' || head?.type === 'camera.rotate') {
      // 两轴按相同比例拆分，使每包都在 [-1, 1] 内，同时保持斜向拖动的方向。
      const count = Math.ceil(Math.max(Math.abs(head.payload.deltaX), Math.abs(head.payload.deltaY)));
      if (count > 1) {
        const deltaX = head.payload.deltaX / count, deltaY = head.payload.deltaY / count;
        head.payload.deltaX -= deltaX;
        head.payload.deltaY -= deltaY;
        return { type: head.type, payload: { deltaX, deltaY } };
      }
    }
    return this.commands.shift();
  }
}
