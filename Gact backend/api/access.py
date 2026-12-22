"""Module access for GACT accounts.

Every account has an account type (staff, client or developer) and a role. The
modules an account may open are the GACT menu groups. Each account type has a
default set; an account can carry its own `modules` list to override it, so access
can later be granted per person without code changes.
"""
from typing import Iterable, Optional

ACCOUNT_TYPES = ("staff", "client", "developer")

# GACT menu groups (PRD V3.0, section 3). The frontend uses the same names.
MODULES = (
    "Home",
    "Prove and define",
    "Architecture",
    "Design and invest",
    "Build",
    "Develop",
    "Verify and test",
    "Run and value",
    "Programmes",
    "GCOM",
    "GDOC",
    "Control",
    "Settings",
)

DEFAULT_MODULES = {
    # GREEN staff see every module; their role decides what they can approve or change.
    "staff": list(MODULES),
    # Clients read their own project view only.
    "client": ["Home", "Run and value", "Programmes", "GDOC", "Settings"],
    # External developers work on assigned packets; no costs, no other projects.
    "developer": ["Home", "Build", "Develop", "Verify and test", "GCOM", "Settings"],
}

# Roles from PRD table 1.1, allowed per account type.
ROLES = {
    "staff": ("CEO", "Key holder", "Builder", "Business owner"),
    "client": ("Client viewer",),
    "developer": ("External developer",),
}
DEFAULT_ROLE = {"staff": "Builder", "client": "Client viewer", "developer": "External developer"}


def modules_for(account_type: str, custom: Optional[Iterable[str]] = None) -> list[str]:
    """The modules an account may open: its own list if set, otherwise its type's default.

    Unknown module names are dropped, so a typo in the database cannot widen access.
    """
    if custom is not None:
        allowed = set(MODULES)
        return [m for m in MODULES if m in set(custom) and m in allowed]
    return list(DEFAULT_MODULES.get(account_type, []))
