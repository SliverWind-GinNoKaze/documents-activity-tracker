import { expect,test } from 'bun:test';
import { SyncLedger } from '../src/core/syncLedger';
test('offline device records are truly unioned; replay is idempotent regardless of wall clock',()=>{
 const a=new SyncLedger(),b=new SyncLedger();
 const one=a.create('manual','a',{seconds:30},'A','a1','2099-01-01');a.merge([one]);
 const two=b.create('manual','b',{seconds:40},'B','b1','1999-01-01');b.merge([two]);
 a.merge(b.all());b.merge(a.all());a.merge(b.all());expect(a.project().size).toBe(2);expect(b.project().size).toBe(2);
});
test('stale edits cannot resurrect a deleted row; concurrent versions remain recoverable',()=>{
 const ledger=new SyncLedger(),original=ledger.create('manual','x',{note:'old'},'A','one','1');ledger.merge([original]);
 const removed=ledger.create('manual','x',undefined,'A','delete','3');
 const updated=ledger.create('manual','x',{note:'offline'},'B','update','2');ledger.merge([removed,updated]);
 expect(ledger.project().get('manual:x')?.action).toBe('delete');expect(ledger.conflicts()).toHaveLength(1);
 const restored=ledger.create('manual','x',updated.value,'A','restore','4');ledger.merge([restored]);
 expect(ledger.project().get('manual:x')?.value).toEqual({note:'offline'});expect(ledger.conflicts()).toHaveLength(0);
});
test('an operation ID collision fails instead of discarding a version',()=>{
 const ledger=new SyncLedger(),op=ledger.create('manual','x',{},'A','id','1');ledger.merge([op]);
 expect(()=>ledger.merge([{...op,value:{note:'different'}}])).toThrow('不同内容');
});
