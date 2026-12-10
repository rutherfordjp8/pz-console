import { BlockList, isIPv4 } from 'node:net';

export function lanSubnet(address: string, prefix: number) {
  if (!isIPv4(address)) throw new Error('Set the LAN listener to a private IPv4 address');
  const [first, second] = address.split('.').map(Number);
  const privatePrefix = first === 10 ? 8
    : first === 172 && second >= 16 && second <= 31 ? 12
      : first === 192 && second === 168 ? 16 : null;
  if (privatePrefix === null || !Number.isInteger(prefix) || prefix < privatePrefix || prefix > 32) {
    throw new Error('The LAN listener requires a subnet contained in a private IPv4 range');
  }
  const subnet = new BlockList();
  subnet.addSubnet(address, prefix, 'ipv4');
  return (client: string | undefined) => Boolean(client && isIPv4(client) && subnet.check(client, 'ipv4'));
}
