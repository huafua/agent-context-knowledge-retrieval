from typing import Literal

def token_count(value: object) -> int | None:
    if isinstance(value, int) and not isinstance(value, bool) and 0 <= value <= 2147483647:
        return value
    return None


class UsageAccumulator:
    def __init__(self, mode: Literal["cumulative", "incremental", "unknown"]):
        self.mode = mode
        self.latest: dict | None = None
        self.totals: dict[str, int | None] | None = None

    def observe(self, record: dict) -> None:
        self.latest = dict(record)
        if self.mode != "incremental":
            return
        fields = ("input_tokens", "output_tokens", "cache_read_tokens", "cache_creation_tokens")
        if self.totals is None:
            self.totals = {field: token_count(record.get(field)) for field in fields}
            return
        for field in fields:
            current = self.totals[field]
            value = token_count(record.get(field))
            self.totals[field] = (
                current + value
                if current is not None and value is not None and current + value <= 2147483647
                else None
            )

    def result(self, terminal: dict | None) -> dict | None:
        if terminal is not None:
            return dict(terminal)
        if self.mode == "cumulative":
            return self.latest
        if self.mode == "incremental" and self.latest is not None and self.totals is not None:
            return {**self.latest, **self.totals, "cost_usd": None}
        return None
