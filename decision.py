"""Local soil-moisture regression and an advisory root-zone water budget.

Use one survey at one depth, in local Cartesian metres. Moisture and target are
volumetric percentages on the same calibration scale. The probe is assumed to
represent the whole root zone. Each grid cell is homogeneous and has equal area.
The radius and risk thresholds are prototype heuristics, not field calibration.
"""

from collections import defaultdict
from heapq import nsmallest
from math import fsum, hypot, isfinite
from statistics import mean

COLS, ROWS = 12, 8


def _number(record, key):
    value = record.get(key)
    if type(value) not in (int, float) or not isfinite(value):
        raise ValueError(f"Expected a finite number for {key}")
    return value


def _predict(sites, x, y, radius, exclude=None):
    """Return estimate, nearest distance and number of participating sites."""
    ranked = nsmallest(4, (
        (hypot(px - x, py - y), px, py, value)
        for (px, py), value in sites.items() if (px, py) != exclude
    ))
    if not ranked:
        return None, None, 0
    # Break equal-distance ties by location, independent of measured values.
    nearest, _, _, baseline = ranked[0]
    if nearest == 0:
        return baseline, 0, 1
    local = [(d, value) for d, _, _, value in ranked if d <= radius]
    if len(local) < 2:
        return None, nearest, len(local)
    # Rescale inverse-square weights to keep them <= 1 near a probe.
    weights = [(nearest / d) ** 2 for d, _ in local]
    delta = fsum(w * (value - baseline) for w, (_, value) in zip(weights, local))
    return baseline + delta / fsum(weights), nearest, len(local)


def analyze(points, config):
    """Estimate VWC on a 12x8 grid ordered by increasing y, then x.

    Repeated readings are averaged per location before fitting. Leave out one
    entire location at a time to avoid leakage. MAE is in percentage points
    over predictable sites only, not a confidence interval or a forecast.
    Coverage is the fraction of supported cells. Unknown cells contribute no
    volume to the partial total. Risk describes the current moisture deficit,
    before effective rainfall (mm). Efficiency is a fraction in (0, 1].
    """
    width, height, target, depth, efficiency, rain = (
        _number(config, key)
        for key in ("width", "height", "target", "depth", "efficiency", "rain")
    )
    if min(width, height, depth) <= 0 or not 0 < efficiency <= 1:
        raise ValueError("Expected positive dimensions, depth and efficiency <= 1")
    if not 0 <= target <= 100 or rain < 0:
        raise ValueError("Target must be in [0, 100] and rain nonnegative")

    readings = defaultdict(list)
    for point in points:
        x, y, value = (_number(point, key) for key in ("x", "y", "moisture"))
        if not (0 <= x <= width and 0 <= y <= height and 0 <= value <= 100):
            raise ValueError("Reading outside field or moisture range")
        readings[x, y].append(value)
    sites = {key: mean(values) for key, values in readings.items()}
    dx, dy = width / COLS, height / ROWS
    radius = 2.5 * hypot(dx, dy)
    errors = []
    for (x, y), observed in sites.items():
        estimate, _, _ = _predict(sites, x, y, radius, exclude=(x, y))
        if estimate is not None:
            errors.append(abs(observed - estimate))

    cells = []
    volumes = []
    for row in range(ROWS):
        for col in range(COLS):
            x, y = (col + 0.5) * dx, (row + 0.5) * dy
            moisture, nearest, count = _predict(sites, x, y, radius)
            risk, mm, liters = "unknown", None, None
            if moisture is not None:
                deficit = target - moisture
                risk = "high" if deficit >= 5 else "medium" if deficit > 0 else "low"
                mm = max(0, deficit * depth / 100 - rain) / efficiency
                liters = mm * dx * dy  # 1 mm over 1 square metre = 1 litre
                volumes.append(liters)
            cells.append(dict(x=x, y=y, moisture=moisture, risk=risk, mm=mm,
                              liters=liters, nearest=nearest, neighbors=count))
    return dict(cells=cells, mae=mean(errors) if errors else None,
                mae_count=len(errors), sites=len(sites), radius=radius,
                liters=fsum(volumes), coverage=len(volumes) / len(cells))
