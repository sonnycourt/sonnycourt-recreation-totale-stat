import assert from 'node:assert/strict';
import puppeteer from 'puppeteer';
const browser=await puppeteer.launch({headless:true});
try {
  const page=await browser.newPage();
  await page.goto(new URL('/onboarding/?demo=1',process.env.ONBOARDING_UI_URL).href);
  await page.waitForSelector('#coaching-progress');
  await page.select('[name=coaching_2_status]','unannounced');
  const used=await page.$eval('#coaching-progress',e=>e.textContent);
  await page.select('[name=coaching_2_status]','cancelled');
  const released=await page.$eval('#coaching-progress',e=>e.textContent);
  assert.equal(parseInt(used),parseInt(released)+1);
  console.log('PASS compteur CRM dans Chrome');
} finally { await browser.close(); }
