"""A provider outage staged by a test run, for the mock and replay providers (never the real one).

A test writes a provider error code into the file LLM_FAULT_FILE names (scripts/e2e-stack.sh points it at
`$E2E_RUN_DIR/llm-fault`). While the file holds one, every model call fails with that error before it does
anything else, as the real provider's calls all would during an outage; emptying or removing the file ends it.
An outage is a state, not a number of failed calls: a job that makes several calls at once (exam grading)
meets it on every one of them, so no call succeeds in the middle of it and clears the shared AI status.
"""
from pathlib import Path
from typing import Dict, Optional, Type

from app.services.llm.base import (
    LLMAuthError,
    LLMCreditError,
    LLMError,
    LLMNotConfiguredError,
    LLMRateLimitError,
    LLMUnavailableError,
)

FAULTS: Dict[str, Type[LLMError]] = {
    error.code: error for error in (LLMUnavailableError, LLMRateLimitError, LLMCreditError, LLMAuthError)
}


def staged_fault(fault_file: Optional[str]) -> Optional[LLMError]:
    """The provider error staged in `fault_file`, if any. Read on every call, so a test turns it on and off."""
    if not fault_file:
        return None
    try:
        code = Path(fault_file).read_text().strip()
    except FileNotFoundError:
        return None
    if not code:
        return None
    error = FAULTS.get(code)
    if error is None:
        return LLMNotConfiguredError(f"LLM_FAULT_FILE holds {code!r}; use one of {', '.join(sorted(FAULTS))}")
    return error(f"Staged provider fault {code} (LLM_FAULT_FILE)")
