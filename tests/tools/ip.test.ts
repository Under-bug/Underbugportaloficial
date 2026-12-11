import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isPublicIp } from '../../server-lib/tools/ip.js';

describe('isPublicIp: públicos', () => {
  for (const ip of [
    '8.8.8.8',
    '1.1.1.1',
    '93.184.216.34',
    '11.0.0.1',
    '100.63.255.255',
    '172.32.0.1',
    '2606:4700:4700::1111',
    '2001:4860:4860::8888',
  ]) {
    it(ip, () => assert.equal(isPublicIp(ip), true));
  }
});

describe('isPublicIp: bloqueados', () => {
  const blocked: Array<[string, string]> = [
    ['0.0.0.0', 'this network'],
    ['10.0.0.1', 'privado 10/8'],
    ['10.255.255.255', 'privado 10/8'],
    ['100.64.0.1', 'CGNAT'],
    ['100.127.255.255', 'CGNAT'],
    ['100.100.100.200', 'metadata Alibaba'],
    ['127.0.0.1', 'loopback'],
    ['127.255.255.254', 'loopback'],
    ['168.63.129.16', 'metadata Azure'],
    ['169.254.169.254', 'metadata AWS/GCP/Azure'],
    ['169.254.0.1', 'link-local'],
    ['172.16.0.1', 'privado 172.16/12'],
    ['172.31.255.255', 'privado 172.16/12'],
    ['192.0.0.192', 'metadata Oracle'],
    ['192.0.2.1', 'documentação'],
    ['192.168.1.1', 'privado 192.168/16'],
    ['198.18.0.1', 'benchmark'],
    ['198.51.100.1', 'documentação'],
    ['203.0.113.1', 'documentação'],
    ['224.0.0.1', 'multicast'],
    ['240.0.0.1', 'reservado'],
    ['255.255.255.255', 'broadcast'],
    ['::', 'não especificado'],
    ['::1', 'loopback v6'],
    ['fe80::1', 'link-local v6'],
    ['fc00::1', 'ULA'],
    ['fd00:ec2::254', 'metadata AWS v6'],
    ['ff02::1', 'multicast v6'],
    ['::ffff:10.0.0.1', 'IPv4-mapeado privado'],
    ['::ffff:8.8.8.8', 'IPv4-mapeado (bloqueado por segurança)'],
    ['64:ff9b::808:808', 'NAT64'],
    ['2001:db8::1', 'documentação v6'],
    ['2001::1', 'Teredo / IETF'],
    ['2002:808:808::1', '6to4'],
    ['3fff::1', 'documentação v6'],
    ['fe80::1%eth0', 'com zona'],
    ['não é ip', 'texto'],
    ['1.2.3', 'IPv4 incompleto'],
    ['010.0.0.1', 'zero à esquerda'],
    ['', 'vazio'],
  ];
  for (const [ip, why] of blocked) {
    it(`${ip} (${why})`, () => assert.equal(isPublicIp(ip), false));
  }
});
