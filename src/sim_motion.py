"""Deterministic simulator for the 12 × 8 field graph supplied by Aqua."""

import heapq
import math
from datetime import datetime, timedelta, timezone


def is_cell(i):
    return type(i) is int and 0 <= i < 96


def is_speed(v):
    return type(v) in (int, float) and v in (1, 4, 8, 16, 32, 64)


def graph(plan):
    if not isinstance(plan, dict):
        raise ValueError("需要巡田任务")
    for key in ("missionId", "fieldId"):
        value = plan.get(key)
        if not isinstance(value, str) or not value.strip() or len(value) > 128:
            raise ValueError("请检查任务和田地编号")
    if not is_speed(plan.get("speed")):
        raise ValueError("模拟倍率无效")
    width, height, heights = plan.get("width"), plan.get("height"), plan.get("heights")
    if not all(type(n) in (int, float) and .01 <= n <= 10000 for n in (width, height)):
        raise ValueError("田地尺寸无效")
    if (not isinstance(heights, list) or len(heights) != 96
            or not all(type(z) in (int, float) and -100000 <= z <= 100000 for z in heights)):
        raise ValueError("需要 96 个格心的米制高程")
    xyz = [((i % 12 + .5) * width / 12, (i // 12 + .5) * height / 8, z)
           for i, z in enumerate(heights)]
    # 仅使用平台已核对田界与静态禁区的边，不补齐缺失的格间连线。
    edges = plan.get("edges")
    if not isinstance(edges, list) or len(edges) > 344:
        raise ValueError("通行边列表无效")
    links = [{} for _ in xyz]
    for edge in edges:
        if not isinstance(edge, list) or len(edge) != 2 or not all(map(is_cell, edge)):
            raise ValueError("通行边端点无效")
        a, b = edge
        if abs(a % 12 - b % 12) + abs(a // 12 - b // 12) != 1:
            raise ValueError("只支持上下左右相邻的田格")
        links[a][b] = links[b][a] = math.dist(xyz[a], xyz[b])
    path, stops = plan.get("path"), plan.get("stops")
    for cells, limit in ((path, 96 * 96), (stops, 96)):
        if not isinstance(cells, list) or not 1 <= len(cells) <= limit or not all(map(is_cell, cells)):
            raise ValueError("路径或采样点无效")
    if any(b not in links[a] for a, b in zip(path, path[1:])):
        raise ValueError("路径包含不可通行的边")
    route = iter(path)
    if (path[0] != stops[0] or len(set(stops)) != len(stops)
            or not all(stop in route for stop in stops) or next(route, None) is not None):
        raise ValueError("请核对起点、终点和采样顺序")
    return xyz, links


def shortest_path(links, start, end, blocked):
    """Dijkstra with 3D edge lengths, excluding all obstructions so far."""
    queue = [(0, start)]
    cost, parent = {start: 0}, {}
    while queue:
        distance, a = heapq.heappop(queue)
        if a == end:
            path = [a]
            while path[-1] != start:
                path.append(parent[path[-1]])
            return path[::-1]
        if distance > cost[a]:
            continue
        for b, length in links[a].items():
            new = distance + length
            if b not in blocked and new < cost.get(b, math.inf):
                cost[b], parent[b] = new, a
                heapq.heappush(queue, (new, b))
    return None


class Motion:
    def __init__(self, plan):
        self.xyz, self.links = graph(plan)
        self.mission_id, self.field_id = plan["missionId"], plan["fieldId"]
        self.width, self.height = plan["width"], plan["height"]
        self.path, self.stops = plan["path"][:], plan["stops"][:]
        self.speed, self.state, self.reason = plan["speed"], "running", ""
        self.revision, self.blocked, self.samples = 0, [], []
        self.started = datetime.now(timezone.utc)
        self.index, self.elapsed, self.distance = 0, 0., 0.
        self.pos = self.xyz[self.path[0]]
        self.heading = self._bearing() if len(self.path) > 1 else 0.
        self._next_phase()

    def _bearing(self):
        x, y, _ = self.pos
        u, v, _ = self.xyz[self.path[self.index + 1]]
        return math.atan2(v - y, u - x)

    def _next_phase(self):
        self.progress = 0.
        if len(self.samples) == len(self.stops):
            self.state, self.phase = "complete", "done"
            return
        here = self.path[self.index]
        if here == self.stops[len(self.samples)]:
            self.phase, self.duration = "sampling", 5.
            return
        heading = self._bearing()
        self.turn = math.remainder(heading - self.heading, math.tau)
        if abs(self.turn) > .001:
            self.initial_heading = self.heading
            self.phase, self.duration = "turning", abs(self.turn) * 1.3
        else:
            self.heading = heading
            self.phase, self.duration = "moving", self.links[here][self.path[self.index + 1]] / .8

    def advance(self, seconds):
        remaining = seconds * self.speed
        while self.state == "running" and remaining > 0:
            dt = min(remaining, self.duration - self.progress)
            self.progress += dt
            self.elapsed += dt
            remaining -= dt
            f = self.progress / self.duration
            if self.phase == "moving":
                a, b = self.path[self.index:self.index + 2]
                self.pos = tuple(x + (y - x) * f for x, y in zip(self.xyz[a], self.xyz[b]))
                self.distance += .8 * dt
            elif self.phase == "turning":
                self.heading = self.initial_heading + self.turn * f * f * (3 - 2 * f)
            # 50 次 0.1 秒的累计值可能略小于 5，避免多等一整帧。
            if self.duration - self.progress > 1e-9:
                break
            if self.phase == "moving":
                self.index += 1
                self.pos = self.xyz[self.path[self.index]]
            elif self.phase == "sampling":
                self._sample()
            self._next_phase()

    def _sensors(self):
        x, y, _ = self.pos
        u, v = x / self.width, y / self.height
        moisture = 13 + 12 * u + 8 * v + 3 * math.sin(9 * u + 5 * v)
        return dict(moisture=round(moisture, 1), temperature=round(24 - .16 * moisture + 1.5 * u, 1),
                    battery=round(max(0, 100 - .025 * self.distance - .1 * len(self.samples)), 1))

    def _sample(self):
        x, y, z = self.pos
        when = self.started + timedelta(seconds=self.elapsed)
        cell = self.path[self.index]
        name = f"SIM-{chr(65 + cell // 12)}{cell % 12 + 1}"
        sensor = self._sensors()
        self.samples.append(dict(id=name, x=x, y=y, time=when.isoformat(), moisture=sensor["moisture"],
                                 modules=dict(simulated=True, z=z, temperature=sensor["temperature"],
                                              elapsed=self.elapsed)))

    def _obstacle(self, cell):
        # 已进入一条边时保留当前位姿和这段行程，从前方安全格心重新接续。
        anchor = self.index + int(self.phase == "moving" and self.progress > 0)
        if cell is None:
            cell = next((i for i in self.path[anchor + 1:]
                         if i not in self.stops and i != self.path[self.index]), None)
            if cell is None:
                raise ValueError("前方没有可模拟障碍的非采样格")
        if not is_cell(cell) or cell not in self.path[self.index + 1:] or cell == self.path[self.index]:
            raise ValueError("请选择前方路径上的田格")
        self.blocked.append(cell)
        if cell == self.path[anchor]:
            self.state, self.reason = "blocked", "当前行驶段受阻，已停车"
            return
        remaining = self.stops[len(self.samples):]
        if cell in remaining:
            self.state, self.reason = "blocked", "待采样点被占用，已停车"
            return
        path = self.path[:anchor + 1]
        for target in remaining:
            segment = shortest_path(self.links, path[-1], target, self.blocked)
            if not segment:
                self.state, self.reason = "blocked", "无法绕行至剩余采样点，已停车"
                return
            path.extend(segment[1:])
        self.path = path
        self.revision += 1
        self.reason = "已绕开障碍，保留原采样顺序"
        if self.phase != "sampling" and anchor == self.index:
            self._next_phase()

    def command(self, action, value=None):
        if action == "stop" and self.state in ("running", "paused", "blocked"):
            self.state = "stopped"
        elif action == "pause" and self.state == "running":
            self.state = "paused"
        elif action == "resume" and self.state == "paused":
            self.state = "running"
        elif action == "speed" and is_speed(value) and self.state in ("running", "paused"):
            self.speed = value
        elif action == "obstacle" and self.state in ("running", "paused"):
            self._obstacle(value)
        else:
            raise ValueError("当前状态不支持此操作，或模拟倍率无效")

    def snapshot(self):
        x, y, z = self.pos
        f = self.progress / self.duration
        probe = min(1, 3 * f, 3 * (1 - f)) if self.phase == "sampling" else 0
        telemetry = dict(x=x, y=y, z=z, heading=self.heading, phase=self.phase, elapsed=self.elapsed,
                         distance=self.distance, count=len(self.samples), probe=probe)
        return dict(missionId=self.mission_id, fieldId=self.field_id, state=self.state, speed=self.speed,
                    revision=self.revision, path=self.path[:], blocked=self.blocked[:], reason=self.reason,
                    telemetry=telemetry, sensors=self._sensors(), samples=self.samples[:])
