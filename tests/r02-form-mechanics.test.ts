import {test} from 'node:test';
import assert from 'node:assert/strict';
import {validateFormAnswers} from '../backend/modules/forms/formAnswers.ts';

test('repeatable table answer rows honor the published schema and max_rows bound',()=>{
 const fields=[{key:'checks',type:'REPEATABLE_TABLE',required:true,validation:{max_rows:2,columns:[
  {key:'item',label:'Item',type:'TEXT',required:true},
  {key:'result',label:'Result',type:'PASS_FAIL',required:true},
 ]}}];
 assert.deepEqual(validateFormAnswers(fields,{checks:[{item:'Breaker',result:'PASS'},{item:'Outlet',result:'FAIL'}]}),[]);
 assert.ok(validateFormAnswers(fields,{checks:[{item:'Breaker',result:'PASS'},{item:'Outlet',result:'FAIL'},{item:'Light',result:'PASS'}]}).length,'rows beyond max_rows are rejected');
 assert.ok(validateFormAnswers(fields,{checks:[{item:'Breaker',result:'PASS',unexpected:'value'}]}).length,'unknown column values are rejected');
 assert.ok(validateFormAnswers(fields,{checks:[{item:'',result:'PASS'}]}).length,'required row cells are enforced');
});

test('read-only autofill answer data remains a string value',()=>{
 const fields=[{key:'job_title',type:'READONLY_AUTOFILL',required:true}];
 assert.deepEqual(validateFormAnswers(fields,{job_title:'Inspection'}),[]);
 assert.ok(validateFormAnswers(fields,{job_title:42}).length);
});
