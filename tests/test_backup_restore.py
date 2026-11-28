import json
import os
import subprocess
from pathlib import Path

import pytest


@pytest.mark.parametrize(
    ("change", "expected"),
    [
        ("none", "DOCKER PREFLIGHT REACHED"),
        ("third mount", "Unexpected db volume mounts"),
        ("wrong target", "Unexpected db volume mounts"),
        ("foreign name", "Refusing non-project postgres_socket volume"),
        ("external", "Refusing invalid postgres_socket volume"),
        ("extra definition", "Unexpected Compose volume definitions"),
    ],
)
def test_backup_drill_validates_mounts_before_docker_preflight(tmp_path, change, expected):
    docker = tmp_path / "docker"
    docker.write_text(
        """#!/usr/bin/env python3
import json
import os
import sys

args = sys.argv[1:]
if args[-3:] != ["config", "--format", "json"]:
    sys.exit("DOCKER PREFLIGHT REACHED")
project = args[args.index("-p") + 1]
cfg = json.loads(os.environ["DRILL_CONFIG"].replace("PROJECT", project))
print(json.dumps(cfg))
"""
    )
    docker.chmod(0o755)
    mounts = [
        {"type": "volume", "source": "postgres_data", "target": "/var/lib/postgresql/data"},
        {"type": "volume", "source": "postgres_socket", "target": "/var/run/postgresql"},
    ]
    volumes = {mount["source"]: {"name": f"PROJECT_{mount['source']}"} for mount in mounts}
    if change == "third mount":
        mounts.append({"type": "tmpfs", "target": "/extra"})
    if change == "wrong target":
        mounts[1]["target"] = "/wrong"
    if change == "foreign name":
        volumes["postgres_socket"]["name"] = "other_project_postgres_socket"
    if change == "external":
        volumes["postgres_socket"]["external"] = True
    if change == "extra definition":
        volumes["extra"] = {"name": "other_project_extra"}
    config = {"name": "PROJECT", "services": {"db": {"volumes": mounts}}, "volumes": volumes}
    result = subprocess.run(
        ["bash", str(Path(__file__).resolve().parents[1] / "scripts/verify_backup_restore.sh")],
        env={
            **os.environ,
            "PATH": f"{tmp_path}:{os.environ['PATH']}",
            "DRILL_CONFIG": json.dumps(config),
        },
        capture_output=True,
        text=True,
        timeout=10,
        check=False,
    )
    assert result.returncode != 0
    assert expected in result.stderr
    if change != "none":
        assert "DOCKER PREFLIGHT REACHED" not in result.stderr
