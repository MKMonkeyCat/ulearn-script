"""
Get the list of organizations from the TronClass API.

Need to set the following environment variables:
- TRONCLASS_ORGS_LC_ID
- TRONCLASS_ORGS_LC_KEY
"""

import ipaddress
import os
from urllib.parse import urlparse

import requests

data = requests.get(
    "https://api-org.tronclass.com.tw/orgs",
    headers={
        "X-LC-Id": os.environ["TRONCLASS_ORGS_LC_ID"],
        "X-LC-Key": os.environ["TRONCLASS_ORGS_LC_KEY"],
    },
    timeout=30,
).json()["results"]

HOME = ("tronclass.com", "tronclass.com.tw", "tronclass.com.cn")


def is_ip(host: str) -> bool:
    try:
        ipaddress.ip_address(host)
        return True
    except ValueError:
        return False


seen = {}
for org in data:
    if org.get("env") != "prod" or "apiUrl" not in org:
        continue
    u = urlparse(org["apiUrl"])
    hostname = (u.hostname or "").lower()
    if (
        u.scheme != "https"
        or u.port not in (None, 443)
        or not hostname
        or is_ip(hostname)
        or any(hostname == d or hostname.endswith("." + d) for d in HOME)
    ):
        continue
    seen.setdefault(hostname, org["orgName"])

print("// 以下為自動生成，請勿手動修改，若要更新請執行 `python3 scripts/get_orgs.py > const.ts`")
print("// 請注意，這個列表可能會包含一些不再使用的組織")
print("// 若該表中您的學校不再其中，請聯絡我們以便更新")
print("export const LEARNING_PLATFORM_DOMAINS = [")
print("  // Home")
for d in HOME:
    print(f"  '{d}',")
for d in HOME:
    print(f"  '*.{d}',")
for hostname, name in seen.items():
    print(f"  // {name}")
    print(f"  '{hostname}',")
print("] as const;")
