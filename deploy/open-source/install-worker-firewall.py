#!/usr/bin/env python3
"""Resolve the managed bridge using the same configuration as the platform."""
import json
import os
from pathlib import Path
import subprocess

config = json.loads(Path(os.environ["HARNESS_PLATFORM_CONFIG"]).read_text())
script = Path(__file__).with_name("worker-firewall.sh")
subprocess.run([script, "hsw+", "dynamic", str(config["internalPort"])], check=True)
