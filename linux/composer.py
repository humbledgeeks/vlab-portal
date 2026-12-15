"""Custom blueprints: turns the parts an admin picked in the portal into a LabBuilder blueprint.

A spec comes from the portal's container, so it is not trusted: it can only name things from options(),
numbers within their limits and checked names. Every blueprint written here starts with MARK and its spec,
which is how the portal can show it for editing and how the runner knows which files it may change.
"""
import json
import re
from pathlib import Path

MARK = "# Made with the vLab Portal; changes made by hand are lost when it is edited there. Spec: "
NAME = re.compile(r"lab_[a-z0-9][a-z0-9_]{0,23}")
HOST = re.compile(r"[a-z][a-z0-9-]{0,13}[a-z0-9]")   # 15 at most: a Windows computer name
DOMAIN = "lab.test"
# names LabBuilder's inventory uses itself
RESERVED = {"all", "ungrouped", "localhost", "pfsense", "dc", "winservers", "centos", "ubuntu", "esx", "nestedesx", "vcenter", "vsims",
            "gateway", "dc01", "jump01",
            "on", "off", "yes", "no", "true", "false", "null"}   # not names in YAML

WINDOWS = [["Server2025eval", "Windows Server 2025"], ["Server2022eval", "Windows Server 2022"], ["Server2019eval", "Windows Server 2019"]]
LINUX = [["alma-9", "AlmaLinux 9"], ["rocky-9", "Rocky Linux 9"], ["rhel-9", "RHEL 9"], ["rhel-8", "RHEL 8"]]
WINDOWS_SIZES = {"memoryGB": [2, 4, 128], "cpus": [1, 2, 16], "diskGB": [40, 80, 2000]}
# sizes: lowest, normal, highest. The address is that of the first object of its type.
TYPES = {
    "windows": {"label": "Windows server", "name": "server", "max": 10, "address": 21, "sizes": WINDOWS_SIZES},
    "linux": {"label": "Linux VM", "name": "linux", "max": 10, "address": 31,
              "sizes": {"memoryGB": [2, 4, 128], "cpus": [1, 2, 16], "diskGB": [40, 40, 2000]}},
    "esx": {"label": "Nested ESXi host", "name": "esx", "max": 8, "address": 51,
            "sizes": {"memoryGB": [8, 24, 256], "cpus": [2, 6, 32], "diskGB": [100, 500, 4000]}},
    "vcenter": {"label": "vCenter", "name": "vc", "max": 1, "address": 50, "sizes": {}, "fixedGB": 14},
    "ontap": {"label": "ONTAP simulator", "name": "ontap", "max": 4, "address": 90, "sizes": {}, "fixedGB": 8},
}
DC_GB, GATEWAY_GB = 4, 1


class SpecError(Exception):
    """What is wrong with a spec, to show to the admin."""


def files(labbuilder, pattern, label):
    """[file name, label] of the installers LabBuilder has, newest version first."""
    found = []
    for p in (labbuilder / "files").glob("*"):
        m = re.fullmatch(pattern, p.name)
        if m and p.is_file():
            found.append([p.name, f"{label} {m.group(1)}"])
    return sorted(found, key=lambda f: [int(n) for n in re.findall(r"\d+", f[1])], reverse=True)


def options(labbuilder):
    """What can be picked now. ESXi, vCenter and ONTAP: the versions whose installer is in LabBuilder's files/."""
    versions = {
        "windows": WINDOWS,
        "linux": LINUX,
        "esx": files(labbuilder, r"VMware-VMvisor-Installer-(\d+\.\d[\w.-]*?)\.x86_64\.iso", "ESXi"),
        "vcenter": files(labbuilder, r"VMware-vCenter-Server-Appliance-(\d[\w.-]*?)_OVF10\.ova", "vCenter"),
        "ontap": files(labbuilder, r"vsim-netapp-DOT(9\.\d[\w.]*)-cm_nodar\.ova", "ONTAP"),
    }
    return {"types": {t: {**{k: v for k, v in d.items() if k != "address"}, "versions": versions[t]} for t, d in TYPES.items()},
            "windows": WINDOWS, "jumpSizes": WINDOWS_SIZES, "fixedGB": DC_GB + GATEWAY_GB, "reserved": sorted(RESERVED)}


def validate(spec, opts):
    """The spec with only the fields used here, all checked."""
    def pick(value, versions, what):
        if value not in [v[0] for v in versions]:
            raise SpecError(f"{what}: pick a version from the list.")
        return value

    def sizes(source, limits, what):
        out = {}
        for key, (low, _, high) in limits.items():
            n = source.get(key)
            if type(n) is not int or not low <= n <= high:
                label = {"memoryGB": "memory (GB)", "cpus": "CPUs", "diskGB": "disk (GB)"}[key]
                raise SpecError(f"{what}: {label} must be a whole number from {low} to {high}.")
            out[key] = n
        return out

    def flag(source, key):
        if type(source.get(key, False)) is not bool:
            raise SpecError("The lab description is not valid.")
        return source.get(key, False)

    if not isinstance(spec, dict) or not all(isinstance(spec.get(k), dict) for k in ("dc", "jump")) \
            or not isinstance(spec.get("objects"), list) or not all(isinstance(o, dict) for o in spec["objects"]):
        raise SpecError("The lab description is not valid.")
    name = spec.get("name")
    if not isinstance(name, str) or not NAME.fullmatch(name):
        raise SpecError("The name must start with lab_, followed by up to 24 small letters, digits or underscores.")
    net2 = flag(spec, "net2")
    out = {"name": name, "net2": net2, "dc": {"version": pick(spec["dc"].get("version"), WINDOWS, "Domain controller")},
           "jump": {"version": pick(spec["jump"].get("version"), WINDOWS, "Jump server"), **sizes(spec["jump"], WINDOWS_SIZES, "Jump server")},
           "objects": []}
    used, count = set(), {}
    for o in spec["objects"]:
        kind, host = o.get("type"), o.get("name")
        if not isinstance(kind, str) or kind not in TYPES:
            raise SpecError("The lab description has an unknown type of object.")
        if not isinstance(host, str) or not HOST.fullmatch(host):
            raise SpecError("Object names need 2 to 15 small letters, digits or dashes, starting with a letter and not ending with a dash.")
        t = opts["types"][kind]
        names = {host}
        if kind == "ontap":   # its VM is the cluster's first node
            names.add(f"{host}-01")
            if len(host) > 12:
                raise SpecError(f"{host}: an ONTAP name can have 12 characters at most.")
        taken = names & (used | RESERVED)
        if taken:
            raise SpecError(f"The name {sorted(taken)[0]} is already used in this lab.")
        used |= names
        count[kind] = count.get(kind, 0) + 1
        if count[kind] > t["max"]:
            raise SpecError(f"{t['label']}: a lab can have {t['max']} at most.")
        entry = {"type": kind, "name": host, "version": pick(o.get("version"), t["versions"], host), **sizes(o, t["sizes"], host)}
        if kind in ("windows", "linux", "esx"):
            entry["net2"] = net2 and flag(o, "net2")
        if kind == "windows":
            entry["joinDomain"] = flag(o, "joinDomain")
        out["objects"].append(entry)
    return out


def blueprint(spec):
    """The LabBuilder inventory for a validated spec."""
    lan, lan2 = "{{ lab_networks.lan.portgroup }}", "{{ lab_networks.lan2.portgroup }}"
    ip = lambda n: f"192.168.0.{n}"
    sized = lambda o: {"vm_memory_mb": o["memoryGB"] * 1024, "vm_num_cpus": o["cpus"], "vm_disk_gb": o["diskGB"]}
    both = lambda o: {"ethernet_ports": {"eth0": lan, "eth1": lan2}} if o["net2"] else {}
    thin = lambda unit, gb: {"size_gb": gb, "controller_type": "nvme", "controller_number": 0, "unit_number": unit, "type": "thin"}

    gateway = {
        "ip_address": ip(1), "rdp_jumphost": ip(20),
        "interfaces": {"wan": "{{ lab_networks.wan.portgroup }}", "lan": lan, **({"opt1": lan2} if spec["net2"] else {})},
        "lan": {"address": ip(1), "netmask_cidr": 24, "domain": DOMAIN, "dns_server": ip(11), "dhcp_start": ip(150), "dhcp_end": ip(200)}}
    if spec["net2"]:
        gateway["opt1"] = {"address": "192.168.10.1", "netmask_cidr": 24, "dhcp_start": "192.168.10.100", "dhcp_end": "192.168.10.200"}
    groups = {
        "pfsense": {"gateway": gateway},
        "dc": {"dc01": {"version": spec["dc"]["version"], "ip_address": ip(11), "vm_memory_mb": DC_GB * 1024}},
        "winservers": {"jump01": {"version": spec["jump"]["version"], "ip_address": ip(20), "join_domain": True, **sized(spec["jump"])}}}
    count = {}
    for o in spec["objects"]:
        kind, host = o["type"], o["name"]
        n = count[kind] = count.get(kind, -1) + 1
        address = TYPES[kind]["address"] + n
        if kind == "windows":
            groups["winservers"][host] = {"version": o["version"], "ip_address": ip(address), "join_domain": o["joinDomain"], **sized(o), **both(o)}
        elif kind == "linux":
            distro, version = o["version"].split("-")
            groups.setdefault("centos", {})[host] = {"distro": distro, "version": version, "ip_address": ip(address), **sized(o), **both(o)}
        elif kind == "vcenter":
            groups["vcenter"] = {host: {"ip_address": ip(address), "vm_fqdn": f"{host}.{DOMAIN}", "ovf_file": f"files/{o['version']}"}}
        elif kind == "esx":
            groups.setdefault("esx", {})[host] = {
                "ip_address": ip(address), "install_iso": o["version"], "vm_memory_mb": o["memoryGB"] * 1024, "vm_num_cpus": o["cpus"],
                "create_local_vmfs": "False", "enable_ssh": "True",
                "ethernet_ports": {"eth0": lan, "eth1": lan, **({"eth2": lan2, "eth3": lan2} if o["net2"] else {})},
                "disks": [thin(0, 128), thin(1, o["diskGB"])]}
        elif kind == "ontap":
            node, cluster_ip = f"{host}-01", TYPES[kind]["address"] + 2 * n
            groups.setdefault("vsims", {})[node] = {
                "cluster_name": host, "cluster_mgmt_ip": ip(cluster_ip), "ip_address": ip(cluster_ip + 1),
                "ovf_version": o["version"][len("vsim-netapp-DOT"):-len("-cm_nodar.ova")],
                # a single node with 12 thin disks, as in LabBuilder's lab_shift
                "disk_model": "vscsi", "shelf0_disk_size": 102400, "shelf0_disk_count": 12, "fake_ssd_disk_size": 102400, "adp_enabled": "true",
                "extra_commands": [f"storage disk assign -node {node} -auto", f"storage aggregate auto-provision -nodes {node} -skip-confirmation"]}
    return {"all": {
        "vars": {
            "lab_name": spec["name"], "lab_prefix": "{{ lab_name }}_", "lab_password": "{{ default_lab_password }}",
            "lab_vm_datastore": "{{ lab_name }}",
            "lab_networks": {
                "wan": {"portgroup": "{{ vm_network }}"},
                "lan": {"portgroup": "{{ lab_name }}_net1", "cidr": "192.168.0.0/24", "gateway": ip(1), "dns": [ip(11)]},
                **({"lan2": {"portgroup": "{{ lab_name }}_net2"}} if spec["net2"] else {})},
            "lab_domain_name": DOMAIN, "lab_domain_controller": "dc01"},
        "children": {g: {"hosts": hosts} for g, hosts in groups.items()}}}


def to_yaml(value, indent=0):
    """Enough YAML for blueprint(): the host's Python may have no yaml module. Strings are JSON strings, which are valid YAML."""
    pad, lines = "  " * indent, []
    for key, item in value.items() if isinstance(value, dict) else [(None, v) for v in value]:
        start = f"{pad}- " if key is None else f"{pad}{key}:"
        if isinstance(item, (dict, list)) and key is not None:
            lines += [start, to_yaml(item, indent + 1)]
        elif isinstance(item, dict):   # a list of dicts
            lines.append(start + to_yaml(item, indent + 1).lstrip())
        else:
            lines.append(start + ("" if key is None else " ") + json.dumps(item))
    return "\n".join(lines)


def text(spec):
    return f"{MARK}{json.dumps(spec)}\n{to_yaml(blueprint(spec))}\n"


def read_spec(path):
    """The spec of a blueprint written here; None for any other."""
    try:
        with open(path) as f:
            line = f.readline()
        return json.loads(line[len(MARK):]) if line.startswith(MARK) else None
    except (OSError, ValueError):
        return None
