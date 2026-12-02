// A stand-in Ledger transport that answers the few commands used. Never used with hardware.
import { ApduResponse, TransportConnectedDevice } from '@ledgerhq/device-management-kit';
import { Transaction, concat, getBytes, hexlify, toUtf8Bytes } from 'ethers';
import { Right } from 'purify-ts';
import { of } from 'rxjs';

const bytes = (...parts) => getBytes(concat(parts.map((p) => (Array.isArray(p) ? Uint8Array.from(p) : p))));
const text = (value) => [value.length, ...toUtf8Bytes(value)];
const reply = (data) => Right(new ApduResponse({ statusCode: Uint8Array.from([0x90, 0]), data }));

export function fakeLedger({ key, address, app = 'Eth Recovery', blind = true, model = 'nanoSP' }) {
  const apdus = [];
  const factory = ({ deviceModelDataSource }) => {
    const deviceModel = deviceModelDataSource.getAllDeviceModels().find((m) => m.id === model);
    const device = { id: 'fake', deviceModel, transport: 'FAKE' };
    return {
      getIdentifier: () => 'FAKE',
      isSupported: () => true,
      startDiscovering: () => of(device),
      stopDiscovering: () => {},
      listenToAvailableDevices: () => of([device]),
      connect: async () => Right(new TransportConnectedDevice({
        id: 'fake', deviceModel, type: 'USB', transport: 'FAKE',
        sendApdu: async (apdu) => {
          const sent = hexlify(apdu).slice(2);
          apdus.push(sent);
          if (sent.startsWith('b001')) return reply(bytes([1], text(app), text('1.13.0')));
          if (sent.startsWith('e002')) {
            return reply(bytes([65, 4], new Array(64).fill(1), text(address.slice(2))));
          }
          if (sent.startsWith('e006')) return reply(bytes([blind ? 1 : 0, 1, 13, 0]));
          if (sent.startsWith('e004')) {
            // Header (5 bytes), path count and five indexes (21 bytes), then the transaction.
            const signature = key.sign(Transaction.from(hexlify(apdu.slice(26))).unsignedHash);
            return reply(bytes([signature.yParity], signature.r, signature.s));
          }
          return Right(new ApduResponse({ statusCode: Uint8Array.from([0x6d, 0]), data: new Uint8Array() }));
        },
      })),
      disconnect: async () => Right(undefined),
    };
  };
  return { factory, apdus, signRequests: () => apdus.filter((a) => a.startsWith('e004')) };
}
