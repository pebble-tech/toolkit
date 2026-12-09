import { describe, expect, test } from 'vitest';

import { requireLocalDatabaseServer, requireLocalUrl } from './testing.js';

// The end-to-end run signs in and uploads: it refuses any host but this machine, before a request or a database is made.
describe('the local end-to-end guard', () => {
  test('takes this machine', () => {
    expect(requireLocalUrl('CMS', 'http://127.0.0.1:3199').hostname).toBe('127.0.0.1');
    expect(requireLocalUrl('CMS', 'http://localhost:3199').hostname).toBe('localhost');
    expect(requireLocalUrl('CMS', 'http://LOCALHOST:3199/api?x=1').hostname).toBe('localhost');
    expect(requireLocalUrl('CMS', 'http://[::1]:3199').hostname).toBe('[::1]');
  });

  test.each([
    'https://cms-bfa-stg.pebbletech.my',
    'https://cms-bfa.pebbletech.my',
    'https://bfa.pebbletech.my',
    'http://127.0.0.1.example.com',
    'not a url',
    // `new URL` finds localhost in each; curl, a script or a plainer parser can find the other host.
    'http://127.0.0.1:3199\\@cms.example.com',
    'http://localhost:3199#@cms.example.com',
    'http://localhost:3199/?next=@cms.example.com',
    'http://cms.example.com@localhost:3199',
    'http://%6cocalhost:3199',
    'http://local\thost:3199',
  ])('refuses the CMS at %s', (value) => {
    expect(() => requireLocalUrl('CMS', value)).toThrow(/CMS/);
  });

  test('never puts the URL in the message', () => {
    expect(() => requireLocalUrl('CMS', 'https://user:secretpw@cms.example.com')).toThrow(/^(?![\s\S]*secretpw)/);
    expect(() => requireLocalUrl('CMS', 'not a url secretpw')).toThrow(/^(?![\s\S]*secretpw)/);
  });

  test.each([
    'postgresql:///postgres',
    'postgres:///postgres',
    'postgresql://postgres:postgres@localhost:5432/postgres',
    'postgresql://127.0.0.1/postgres',
    'postgresql://[::1]:5432/postgres',
    'postgresql://%2Fvar%2Frun%2Fpostgresql/postgres',
    'postgresql://%2Ftmp/postgres',
    'postgresql:///postgres?host=/var/run/postgresql',
    'postgresql://localhost/postgres?sslmode=disable&connect_timeout=5',
    'postgresql://u%40x:p%40ss%3Fw@localhost/postgres',
    'postgresql:///postgres?%68ost=%2Ftmp',
  ])('takes the database server at %s', (value) => {
    expect(() => requireLocalDatabaseServer(value, {})).not.toThrow();
  });

  test.each([
    'postgresql://u:p@db.example.com:5432/postgres',
    // libpq takes these over the host in the URL.
    'postgresql://localhost/postgres?host=db.example.com',
    'postgresql://localhost/postgres?hostaddr=203.0.113.9',
    'postgresql:///postgres?host=db.example.com',
    'postgresql:///postgres?hostaddr=203.0.113.9',
    'postgresql://localhost/postgres?service=prod',
    'postgresql://localhost/postgres?options=-c%20search_path%3Dx',
    'postgresql://localhost/postgres?host=%2Ftmp&host=db.example.com',
    'postgresql://localhost/postgres?passfile=/tmp/x&target_session_attrs=any',
    // More than one host.
    'postgresql://localhost,db.example.com/postgres',
    'postgresql://db.example.com,localhost/postgres',
    'postgresql://localhost:5432,db.example.com:5432/postgres',
    // A socket folder that is not a local one, or that climbs out of one.
    'postgresql://%2Fmnt%2Fremote/postgres',
    'postgresql://%2Ftmp%2F..%2Fmnt/postgres',
    'postgresql:///postgres?host=/mnt/remote',
    // libpq splits a host on commas: a local-looking socket folder can carry a second, remote host.
    'postgresql://%2Ftmp%2Fa%2Cdb.example.com/postgres',
    'postgresql://%2Fvar%2Frun%2Fpostgresql%2Fx%2C203.0.113.7/postgres',
    'postgresql:///postgres?host=/tmp/a,db.example.com',
    'postgresql:///postgres?host=%2Ftmp%2Fa%2C203.0.113.7',
    // libpq reads a literal # as URL text, so what follows it still applies.
    'postgresql:///postgres#ignored?host=db.example.com&dbname=postgres',
    'postgresql://localhost/postgres#x',
    // Look-alikes and other forms.
    'postgresql://localhost.example.com/postgres',
    'postgresql://127.0.0.1.example.com/postgres',
    'postgresql://localhost@db.example.com/postgres',
    // libpq ends the user part at the first @ before a /, even past a ?: each of these connects to 127.0.0.2.
    'postgresql://localhost?port=5432@127.0.0.2/postgres',
    'postgresql://:?port=5432@127.0.0.2/postgres',
    'postgresql://?sslmode=disable@127.0.0.2/postgres',
    // An @ in the path (a real one is %40), or a second @ in the authority, which libpq and a URL parser split apart.
    'postgresql://localhost/postgres@127.0.0.2',
    'postgresql://u@127.0.0.2@localhost/postgres',
    'host=db.example.com dbname=postgres',
    'mysql://localhost/postgres',
    '',
  ])('refuses the database server at %s', (value) => {
    expect(() => requireLocalDatabaseServer(value, {})).toThrow(/this machine|server/);
  });

  test('never puts a password in the message', () => {
    for (const value of [
      'postgresql://u:secretpw@db.example.com/postgres',
      'postgresql://localhost/postgres?password=secretpw&host=db.example.com',
    ]) {
      expect(() => requireLocalDatabaseServer(value, {})).toThrow(/^(?![\s\S]*secretpw)[\s\S]*this machine/);
    }
  });

  test('refuses an environment that points libpq at another server even when the URL names localhost', () => {
    for (const env of [{ PGHOSTADDR: '203.0.113.9' }, { PGSERVICE: 'prod' }, { PGSERVICEFILE: '/x' }]) {
      expect(() => requireLocalDatabaseServer('postgresql://localhost/postgres', env)).toThrow(/this machine|server/);
      expect(() => requireLocalDatabaseServer('postgresql://%2Ftmp/postgres', env)).toThrow(/this machine|server/);
    }
    expect(() =>
      requireLocalDatabaseServer('postgresql://localhost/postgres', { PGHOSTADDR: '127.0.0.1' })
    ).not.toThrow();
    expect(() =>
      requireLocalDatabaseServer('postgresql://localhost/postgres', { PGHOST: 'db.example.com' })
    ).not.toThrow();
  });

  test('refuses a URL with no host when the environment points libpq at another one', () => {
    for (const env of [
      { PGHOST: 'db.example.com' },
      { PGHOSTADDR: '203.0.113.9' },
      { PGSERVICE: 'prod' },
      { PGSERVICEFILE: '/x' },
    ]) {
      expect(() => requireLocalDatabaseServer('postgresql:///postgres', env)).toThrow(/this machine|server/);
    }
    expect(() => requireLocalDatabaseServer('postgresql:///postgres', { PGHOST: '/var/run/postgresql' })).not.toThrow();
    expect(() => requireLocalDatabaseServer('postgresql:///postgres', { PGHOST: 'localhost' })).not.toThrow();
    // libpq decodes the key, so an encoded `host` is a host parameter and PGHOST no longer applies.
    expect(() =>
      requireLocalDatabaseServer('postgresql:///postgres?%68ost=%2Ftmp', { PGHOST: 'db.example.com' })
    ).not.toThrow();
  });
});
