from app.chat.usage import UsageAccumulator


def test_cumulative_usage_prefers_terminal_total_without_double_counting():
    usage = UsageAccumulator("cumulative")
    usage.observe({"input_tokens": 1000, "output_tokens": 100, "source": "mock_test_data"})
    usage.observe({"input_tokens": 1300, "output_tokens": 220, "source": "mock_test_data"})
    assert usage.result({"input_tokens": 1300, "output_tokens": 220}) == {
        "input_tokens": 1300, "output_tokens": 220,
    }


def test_explicit_incremental_usage_is_summed_without_inventing_missing_values():
    usage = UsageAccumulator("incremental")
    usage.observe({"input_tokens": 1000, "output_tokens": 100, "source": "mock_test_data"})
    usage.observe({"input_tokens": 300, "output_tokens": 120, "source": "mock_test_data"})
    result = usage.result(None)
    assert result["input_tokens"] == 1300
    assert result["output_tokens"] == 220
    assert result["cache_read_tokens"] is None
    assert result["cost_usd"] is None


def test_unknown_semantics_never_infer_totals():
    usage = UsageAccumulator("unknown")
    usage.observe({"input_tokens": 1000, "output_tokens": 100})
    assert usage.result(None) is None
