import test from 'node:test'
import assert from 'node:assert/strict'
import {roster} from '../../src/tourno/rosters.mjs'
import {candidates,fullNameMatches,normalize} from '../../src/tourno/skaterNames.mjs'

test('both feeds recognize the published team-specific full names',()=>{
  const cases=[
    ['NOR','Benjamin Haglund','Benjamin Ask Haglund'],
    ['NOR','Alexander Kionig','Alexander Moltu Kiønig'],
    ['NOR','Noah Gagnaas','Noah Sandø Gagnås'],
    ['NOR','Fredrik Lunde','Fredrik Tunge Lunde'],
    ['NOR','Birk Hjelmaas','Birk Hjelmås'],
    ['NOR','Tor Elis Hansson','Tor Elis Viking Hansson'],
    ['NOR','Niclas Ekeland','Niclas Kylevik Ekeland'],
    ['NOR','Axel Christoffersen','Axel Eker Christoffersen'],
    ['NOR','Romeo Sorensen','Romeo Edvardsen Sørensen'],
    ['NOR','Jonas Gulbrandsen','Jonas Frostestad Gulbrandsen'],
    ['NOR','Tobias Stensland','Tobias Aase Stensland'],
    ['NOR','Mathias Lierhagen','Mathias Wetlesen Lierhagen'],
    ['SWE','Casper Juustovaara','Casper Juustovaara Karlsson'],
    ['CZE','Matous Kucharcik','Jan Matouš Kucharčík'],
    ['CZE','Matouš Jan Kucharčík','Jan Matouš Kucharčík'],
    ['SUI','Simon Baer','Simon Bär'],
    ['SUI','Jan Kneubuehler','Jan Kneubühler'],
    ['LAT','Roberts Polis','Roberts Jānis Polis'],
    ['LAT','Leonards Grundmanis','Leonards Aleksandrs Grundmanis'],
  ]
  for(const [team,label,name] of cases){
    for(const resolve of [candidates,fullNameMatches]){
      const player=roster.find(p=>p.team===team&&p.name===name)
      assert.ok(player,name)
      assert.deepEqual(resolve(roster,team,label),[player],label)
      assert.deepEqual(resolve(roster,team,name),[player],name)
      assert.deepEqual(resolve(roster,'USA',label),[],label)
    }
  }
})

test('only the scoreboard accepts surname forms and matching initials',()=>{
  assert.equal(normalize('Kiønig, Šárka-Łß'),'kionigsarkalss')
  for(const [team,label,name] of [
    ['NOR','Ask Haglund.','Benjamin Ask Haglund'],
    ['NOR','Hjelmaas','Birk Hjelmås'],
    ['NOR','N. Gagnaas','Noah Sandø Gagnås'],
    ['SWE','Juustovaara Karlsson','Casper Juustovaara Karlsson'],
    ['SWE','Juustovaara','Casper Juustovaara Karlsson'],
    ['SUI','KNEUBUEHLER','Jan Kneubühler'],
    ['SUI','S. Baer','Simon Bär'],
    ['CZE','M. Kucharčík','Jan Matouš Kucharčík'],
    ['GER','G. Griva','Gustavs Griva'],
    ['GER','R. Griva','Rihards Griva'],
  ]){
    assert.deepEqual(candidates(roster,team,label).map(p=>p.name),[name],label)
    assert.deepEqual(fullNameMatches(roster,team,label),[],label)
  }
})

test('preserve ambiguous matches and reject unknown, partial or wrong-team names',()=>{
  const collision={id:'other',team:'SUI',name:'Simon Baer'}
  const pool=[...roster,collision]
  for(const resolve of [candidates,fullNameMatches]){
    assert.equal(resolve(pool,'SUI','Simon Baer').length,2)
    assert.deepEqual(resolve([{team:'USA',name:'Simon Bär'}],'USA','Simon Baer'),[])
    assert.deepEqual(resolve(roster,'NOR','Casper Haglund'),[])
    assert.deepEqual(resolve(roster,'NOR','Benjamin H.'),[])
    assert.deepEqual(resolve(roster,'CZE','Benjamin Ask Haglund'),[])
    for(const label of ['','Haglund2','???','Kobla','T. Haglund',null]){
      assert.deepEqual(resolve(roster,'NOR',label),[])
    }
  }
  assert.equal(candidates(roster,'GER','Griva').length,2)
  assert.equal(candidates(pool,'SUI','S. Baer').length,2)
})
