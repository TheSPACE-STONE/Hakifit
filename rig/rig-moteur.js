// moteur/rig.ts
import * as THREE from "three";
var IDENTITY = new THREE.Quaternion();
var FREE = [-180, 180];
var _q = new THREE.Quaternion();
var _v = new THREE.Vector3();
var rad = THREE.MathUtils.degToRad;
var deg = THREE.MathUtils.radToDeg;
var wrap = (a) => a - 360 * Math.ceil((a - 180) / 360);
var Rig = class {
  #directions = /* @__PURE__ */ new Map();
  joints;
  index;
  #rhythm;
  #arms = [];
  #follows = [];
  brought = [];
  constructor(meta) {
    this.index = new Map(meta.joints.map((j, i) => [j.name, i]));
    this.joints = meta.joints.map((j, i) => {
      const parent = j.parent === null ? -1 : this.index.get(j.parent);
      if (parent >= i) throw new Error(`joint ${j.name} comes before its parent`);
      const position = new THREE.Vector3(...j.position);
      const offset = parent < 0 ? position.clone() : position.clone().sub(new THREE.Vector3(...meta.joints[parent].position));
      return {
        name: j.name,
        index: i,
        parent,
        position,
        offset,
        dof: Object.entries(j.dof).map(
          ([name, axis]) => [name, new THREE.Vector3(...axis).normalize()]
        ),
        limits: j.limits ?? {},
        ease: j.ease && { of: this.index.get(j.ease.of), share: j.ease.share },
        keeps: j.keeps === void 0 ? void 0 : this.index.get(j.keeps),
        driven: j.driven ?? false
      };
    });
    const rule = meta.drivers?.shoulder_rhythm;
    if (rule) {
      this.#rhythm = rule;
      for (const side of ["_r", "_l"]) {
        const arm = this.index.get(rule.arm + side);
        const axis = meta.jointRules?.arms[rule.arm + side]?.bone;
        const bone = axis ? new THREE.Vector3(...axis).normalize() : this.joints[this.child(arm)].position.clone().sub(this.joints[arm].position).normalize();
        const turns = Object.entries(rule.split).map(([target, part]) => {
          const [joint, dof] = target.split(".");
          return { joint: this.index.get(joint + side), dof, part };
        });
        const girdle = [];
        const turned = new Set(turns.map((t) => t.joint));
        for (let j = this.joints[arm].parent; turned.size; j = this.joints[j].parent) {
          girdle.unshift(j);
          turned.delete(j);
        }
        this.#arms.push({ arm, bone, girdle, turns });
      }
    }
    for (const [target, sources] of Object.entries(meta.drivers?.with ?? {})) {
      const [joint, dof] = target.split(".");
      for (const [source, share] of Object.entries(sources)) {
        const [of, by] = source.split(".");
        for (const side of ["_r", "_l"]) this.brought.push({ joint: joint + side, dof, of: of + side, by, share });
      }
    }
    for (const f of meta.drivers?.follow ?? []) {
      for (const [side, flip] of [
        ["_r", 1],
        ["_l", -1]
      ]) {
        const joint = this.index.get(f.joint + side);
        const leader = this.index.get(f.of + side);
        let above = leader;
        while (above >= 0 && above !== this.joints[joint].parent) above = this.joints[above].parent;
        if (above < 0) throw new Error(`${f.joint + side} can only follow a joint below its own parent`);
        this.#follows.push({ joint, leader, point: new THREE.Vector3(f.point[0] * flip, f.point[1], f.point[2]) });
      }
    }
  }
  limit(joint, dof) {
    return this.joints[joint].limits[dof]?.limit ?? FREE;
  }
  easy(joint, dof) {
    return this.joints[joint].limits[dof]?.easy ?? FREE;
  }
  compose(joint, angles, out = new THREE.Quaternion()) {
    out.identity();
    for (const [name, axis] of this.joints[joint].dof) {
      const a = angles?.[name];
      if (a) out.multiply(_q.setFromAxisAngle(axis, rad(a)));
    }
    return out;
  }
  solve(given) {
    const angles = { ...given };
    for (const { joint, dof, of, by, share } of this.brought) {
      const own = angles[joint];
      angles[joint] = { ...own, [dof]: (own?.[dof] ?? 0) + share * (given[of]?.[by] ?? 0) };
    }
    const q = this.joints.map((j) => this.compose(j.index, angles[j.name]));
    if (this.#rhythm) {
      for (const arm of this.#arms) {
        const turn = this.#turn(arm, q[arm.arm]);
        const driven = /* @__PURE__ */ new Map();
        for (const { joint, dof, part } of arm.turns) {
          const own = driven.get(joint) ?? { ...angles[this.joints[joint].name] };
          own[dof] = (own[dof] ?? 0) + turn * part;
          driven.set(joint, own);
        }
        for (const [joint, own] of driven) this.compose(joint, own, q[joint]);
        q[arm.arm].premultiply(carriedBy(arm.girdle, q).invert());
      }
    }
    for (const { joint, leader, point } of this.#follows) {
      const moved = point.clone();
      for (let j = leader; j !== this.joints[joint].parent; j = this.joints[j].parent) {
        moved.sub(this.joints[j].position).applyQuaternion(q[j]).add(this.joints[j].position);
      }
      const origin = this.joints[joint].position;
      q[joint].setFromUnitVectors(point.clone().sub(origin).normalize(), moved.sub(origin).normalize());
    }
    return this.settled(q);
  }
  settled(q, of) {
    for (const { index, ease } of this.joints) {
      if (ease && (!of || of.includes(ease.of))) q[index].slerpQuaternions(IDENTITY, q[ease.of], ease.share);
    }
    for (const { index, parent, keeps } of this.joints) {
      if (keeps !== void 0) q[index].copy(this.#between(q, parent, keeps));
    }
    return q;
  }
  girdle(arm) {
    return this.#arms.find((a) => a.arm === arm)?.girdle ?? [];
  }
  turned(arm) {
    return this.#arms.find((a) => a.arm === arm)?.turns ?? [];
  }
  child(joint) {
    return this.joints.findIndex((j) => j.parent === joint && !j.ease && j.keeps === void 0);
  }
  rhythm(arm, rotation) {
    const found = this.#arms.find((a) => a.arm === this.index.get(arm));
    return found && this.#rhythm ? this.#turn(found, rotation) : 0;
  }
  world(q, rootTranslation = [0, 0, 0]) {
    const rotation = [];
    const position = [];
    for (const j of this.joints) {
      if (j.parent < 0) {
        rotation.push(q[j.index].clone());
        position.push(j.offset.clone().add(_v.set(...rootTranslation)));
      } else {
        rotation.push(rotation[j.parent].clone().multiply(q[j.index]));
        position.push(j.offset.clone().applyQuaternion(rotation[j.parent]).add(position[j.parent]));
      }
    }
    return { rotation, position };
  }
  anglesOf(q) {
    const angles = {};
    const arms = new Set(this.#arms.map((a) => a.arm));
    for (const j of this.joints) {
      if (j.dof.length && !j.driven && !arms.has(j.index)) angles[j.name] = this.decompose(j.index, q[j.index]);
    }
    for (const arm of this.#arms) {
      const given = carriedBy(arm.girdle, q).multiply(q[arm.arm]);
      angles[this.joints[arm.arm].name] = this.decompose(arm.arm, given);
      const turn = this.#rhythm ? this.#turn(arm, given) : 0;
      for (const { joint, dof, part } of arm.turns) {
        const own = angles[this.joints[joint].name];
        if (own) own[dof] = (own[dof] ?? 0) - turn * part;
      }
    }
    return angles;
  }
  decompose(joint, given, allowExtra = true) {
    const { dof } = this.joints[joint];
    const target = given.clone().normalize();
    if (dof.length === 1) {
      const [name, axis] = dof[0];
      return { [name]: wrap(2 * deg(Math.atan2(axis.x * target.x + axis.y * target.y + axis.z * target.z, target.w))) };
    }
    if (dof.length === 2) return nearestOfTwo(dof, target);
    if (!dof.length) return {};
    let read = this.#directions.get(joint);
    if (!read) {
      read = directions(this.joints[joint]);
      this.#directions.set(joint, read);
    }
    return read(target, allowExtra);
  }
  #between(q, a, b) {
    const out = new THREE.Quaternion();
    const down = [];
    while (a !== b) {
      if (a > b) {
        out.multiply(_q.copy(q[a]).invert());
        a = this.joints[a].parent;
      } else {
        down.push(b);
        b = this.joints[b].parent;
      }
    }
    for (const j of down.reverse()) out.multiply(q[j]);
    return out;
  }
  #turn(arm, armRotation) {
    const { from, share, limit } = this.#rhythm;
    const rhythm = (degrees) => THREE.MathUtils.clamp((degrees - from) * share, 0, limit);
    const direction = _v.copy(arm.bone).applyQuaternion(armRotation);
    const lifted = deg(Math.acos(THREE.MathUtils.clamp(arm.bone.dot(direction), -1, 1)));
    const behind = deg(Math.asin(THREE.MathUtils.clamp(-direction.z, 0, 1)));
    return rhythm(lifted) - 2 * rhythm(behind);
  }
};
function carriedBy(joints, q) {
  return joints.reduce((carried, j) => carried.multiply(q[j]), new THREE.Quaternion());
}
function toRotations(rig, q) {
  return Object.fromEntries(rig.joints.map((j) => [j.name, q[j.index].toArray()]));
}
function fromRotations(rig, rotations) {
  return rig.joints.map(
    (j) => rotations[j.name] ? new THREE.Quaternion(...rotations[j.name]).normalize() : new THREE.Quaternion()
  );
}
function nearestOfTwo([[first, a], [second, b]], target) {
  const { x, y, z, w } = target;
  const turned = _v.set(x, y, z);
  const [byA, byB] = [turned.dot(a), turned.dot(b)];
  const byBoth = new THREE.Vector3().crossVectors(a, b).dot(turned) - a.dot(b) * w;
  const difference = Math.atan2(byA - byB, w + byBoth);
  const sum = Math.atan2(byA + byB, w - byBoth);
  return { [first]: wrap(deg(sum + difference)), [second]: wrap(deg(sum - difference)) };
}
var ROUNDING = 1e-6;
function within(degrees, [low, high]) {
  const centre = Number.isFinite(low + high) ? (low + high) / 2 : 0;
  return centre + wrap(degrees - centre);
}
function threeAxes([[, a], [, b], [, c]], ranges) {
  const beside = new THREE.Vector3().crossVectors(b, c);
  const along = b.dot(c);
  const fixed = a.dot(b) * along;
  const [x, y] = [a.dot(c) - fixed, a.dot(beside)];
  const size = Math.hypot(x, y);
  const zero = Math.atan2(y, x);
  const turned = new THREE.Vector3();
  const v = new THREE.Vector3();
  const cross = new THREE.Vector3();
  const rest = new THREE.Quaternion();
  const inner = new THREE.Quaternion();
  return (turn) => {
    turned.copy(c).applyQuaternion(turn);
    const ahead = turned.dot(a);
    const lean = (zero > 0 ? -1 : 1) * Math.acos(THREE.MathUtils.clamp((ahead - fixed) / size, -1, 1));
    function way(signed) {
      const middle = zero + signed;
      inner.setFromAxisAngle(b, middle);
      v.copy(c).applyQuaternion(inner);
      const outer = Math.atan2(cross.crossVectors(v, turned).dot(a), v.dot(turned) - v.dot(a) * ahead);
      rest.setFromAxisAngle(a, outer).multiply(inner).invert().multiply(turn);
      const last = 2 * Math.atan2(c.x * rest.x + c.y * rest.y + c.z * rest.z, rest.w);
      return [outer, middle, last].map((v2, i) => within(deg(v2), ranges[i]));
    }
    return { ways: [way(lean), way(-lean)], reachable: Math.abs(ahead - fixed) <= size };
  };
}
function directions(joint) {
  const axes = joint.dof.slice(-3);
  const ranges = axes.map(([name]) => joint.limits[name]?.limit ?? FREE);
  const read = threeAxes(axes, ranges);
  const fits = (q) => q.every((x, k) => x >= ranges[k][0] && x <= ranges[k][1]);
  const size = (q) => Math.abs(q[0]) + Math.abs(q[1]) + Math.abs(q[2]);
  const extra = joint.dof.length === 4 ? joint.dof[0] : null;
  const result = (q, lead = 0) => {
    const angles = {};
    if (extra) angles[extra[0]] = lead;
    for (let i = 0; i < 3; i++) angles[axes[i][0]] = q[i];
    return angles;
  };
  return (target, allowExtra) => {
    const { ways, reachable } = read(target);
    if (reachable || !extra) {
      const inside = ways.find(fits);
      if (inside) return result(inside);
    }
    let angles = size(ways[1]) < size(ways[0]) - ROUNDING ? ways[1] : ways[0];
    if (!extra || !allowExtra) return result(angles);
    const [low, high] = joint.limits[extra[0]]?.limit ?? FREE;
    const turn = new THREE.Quaternion();
    const at = (angle, side) => {
      const { ways: ways2, reachable: reachable2 } = read(turn.setFromAxisAngle(extra[1], -rad(angle)).multiply(target));
      return reachable2 && fits(ways2[side]) ? ways2[side] : null;
    };
    let best = 0;
    for (let side = 0; side < 2; side++)
      for (const sign of [1, -1]) {
        const stop = best ? Math.ceil(Math.abs(best)) : 180;
        for (let d = 1; d <= stop; d++) {
          let enough = sign * d;
          if (enough < low || enough > high) break;
          let found = at(enough, side);
          if (!found) continue;
          let short = enough - sign;
          for (let i = 0; i < 30; i++) {
            const mid = (short + enough) / 2;
            const part = at(mid, side);
            if (part) {
              found = part;
              enough = mid;
            } else short = mid;
          }
          if (!best || Math.abs(enough) < Math.abs(best) - ROUNDING) {
            angles = found;
            best = enough;
          }
          break;
        }
      }
    return result(angles, best);
  };
}
export {
  Rig,
  fromRotations,
  toRotations
};
