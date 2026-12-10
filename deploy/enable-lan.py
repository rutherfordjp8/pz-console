#!/usr/bin/python3
"""Enable HTTPS on a private IPv4 address assigned to this Debian host."""
import argparse
import grp
import ipaddress
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
import tempfile

CONFIG = Path('/etc/pz-console')
TLS = CONFIG / 'lan'
PRIVATE = tuple(ipaddress.ip_network(value) for value in ('10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'))


def attached_subnet(address):
    interfaces = json.loads(subprocess.check_output(['/usr/sbin/ip', '-j', '-4', 'address', 'show'], text=True))
    matches = {entry['prefixlen'] for interface in interfaces for entry in interface.get('addr_info', [])
               if entry.get('local') == str(address)}
    if len(matches) != 1:
        raise ValueError(f'{address} must be assigned to one IPv4 subnet on this host')
    network = ipaddress.ip_network(f'{address}/{matches.pop()}', strict=False)
    if not any(network.subnet_of(private) for private in PRIVATE):
        raise ValueError('The LAN subnet must be contained in a private IPv4 range')
    return network


def openssl(*args):
    result = subprocess.run(['/usr/bin/openssl', *map(str, args)], capture_output=True, text=True)
    if result.returncode:
        raise ValueError(result.stderr.strip() or 'OpenSSL failed')


def publish(source, target, mode, group=0):
    os.chown(source, 0, group)
    source.chmod(mode)
    source.replace(target)


def activate(address, port):
    network = attached_subnet(address)
    dashboard_group = grp.getgrnam('pz-console').gr_gid
    os.umask(0o077)
    TLS.mkdir(mode=0o750, exist_ok=True)
    os.chown(TLS, 0, dashboard_group)
    TLS.chmod(0o750)
    ca_key, ca_cert = TLS / 'ca.key', CONFIG / 'lan-ca.crt'

    with tempfile.TemporaryDirectory(prefix='lan-', dir=CONFIG) as temp:
        work = Path(temp)
        if ca_key.exists() != ca_cert.exists():
            raise ValueError('LAN certificate authority is incomplete. Restore its key and certificate together.')
        if not ca_key.exists():
            key, cert = work / 'ca.key', work / 'ca.crt'
            openssl('req', '-new', '-x509', '-nodes', '-newkey', 'rsa:3072', '-sha256',
                    '-keyout', key, '-out', cert, '-days', '3650', '-subj', '/CN=PZ Console LAN CA',
                    '-addext', 'basicConstraints=critical,CA:TRUE,pathlen:0',
                    '-addext', 'keyUsage=critical,keyCertSign,cRLSign')
            publish(key, ca_key, 0o600)
            publish(cert, ca_cert, 0o644)

        key, csr, cert = work / 'server.key', work / 'server.csr', work / 'server.crt'
        ext = work / 'server.ext'
        ext.write_text(f'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\n'
                       f'extendedKeyUsage=serverAuth\nsubjectAltName=IP:{address}\n', encoding='ascii')
        openssl('req', '-new', '-nodes', '-newkey', 'rsa:2048', '-sha256',
                '-keyout', key, '-out', csr, '-subj', f'/CN={address}')
        openssl('x509', '-req', '-in', csr, '-CA', ca_cert, '-CAkey', ca_key, '-days', '365',
                '-set_serial', '0x' + secrets.token_hex(16), '-sha256', '-extfile', ext, '-out', cert)
        bundle = work / 'tls.pem'
        bundle.write_bytes(key.read_bytes() + cert.read_bytes())
        publish(bundle, TLS / 'tls.pem', 0o640, dashboard_group)

        environment = work / 'lan.env'
        environment.write_text(f'PZ_LAN_ADDRESS={address}\nPZ_LAN_PREFIX={network.prefixlen}\nPZ_LAN_PORT={port}\n',
                               encoding='ascii')
        publish(environment, CONFIG / 'lan.env', 0o600)

    print(f'LAN HTTPS configured at https://{address}:{port} for {network}.')
    print('Restart pz-console.service to activate it. Client trust certificate is /etc/pz-console/lan-ca.crt.')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('address', type=ipaddress.IPv4Address)
    parser.add_argument('--port', type=int, default=8443)
    args = parser.parse_args()
    if os.geteuid() != 0:
        parser.error('Run with sudo')
    if not 1024 <= args.port <= 65535:
        parser.error('Use a port between 1024 and 65535')
    activate(args.address, args.port)


if __name__ == '__main__':
    try:
        main()
    except (ValueError, OSError, KeyError, subprocess.SubprocessError) as error:
        sys.exit(str(error))
