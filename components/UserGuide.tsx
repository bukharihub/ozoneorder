'use client'

import React, { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { BookOpen, Printer, X } from 'lucide-react'
import { useApp } from './AppProvider'
import { Button } from './Ui'

type Lang = 'en' | 'ur'
type GuideTable = { head: string[]; rows: string[][] }
type GuideSection = {
  heading: string
  paragraphs?: string[]
  steps?: string[]
  bullets?: string[]
  table?: GuideTable
}

const guide: Record<Lang, { title: string; subtitle: string; sections: GuideSection[] }> = {
  en: {
    title: 'OZONE Enterprise ERP — User Guide',
    subtitle: 'Everyday ERP workflows for Company Admin, Store / FG, Accounts and Customer users.',
    sections: [
      {
        heading: '1. Daily workflow overview',
        paragraphs: [
          'OZONE Enterprise ERP manages sales orders, dispatch, tax invoicing, receipts, stock and customer ledgers for one or more companies. Use it in the browser or in the Windows desktop app; both open the same ERP.',
          'Follow the document chain in order: Sales Order → GDN / Gate Pass → Sales Tax Invoice → Bank Receipt → Customer Ledger & Reports. Once a downstream document exists, the earlier voucher becomes read-only.'
        ],
        bullets: [
          'Standard roles: COMPANY_ADMIN, STORE_FG, ACCOUNTS, CUSTOMER. Each role sees only the screens and actions it needs.',
          'Automatic document numbers, live finished-goods stock, FIFO-based stock aging, calculated tax and print-ready A4 vouchers.',
          'Customers can place and track their own orders through the Customer Portal; rates and amounts stay hidden for those accounts.'
        ]
      },
      {
        heading: '2. Sign in and get oriented',
        steps: [
          'Open the ERP web address, or launch the OZONE Enterprise ERP desktop app (internet connection required; use Retry Connection if offline).',
          'Enter your Company Code. Company verification happens automatically.',
          'Enter your username and password, then click Sign in.',
          'CUSTOMER users land in the Customer Portal; COMPANY_ADMIN, STORE_FG and ACCOUNTS users land on the Dashboard with a role-filtered sidebar.',
          'Sessions last 12 hours. Use Change Password to update your own password and Sign out on shared computers.'
        ]
      },
      {
        heading: '3. What each role does',
        paragraphs: [
          'COMPANY_ADMIN: manage users, role permissions, customer logins, linked customers, hidden rates and voucher locks; create or review any voucher, stock, customer, ledger and report.',
          'STORE_FG: review and print sales orders; create, edit, delete and print GDN / Gate Pass vouchers. Posting a GDN reduces stock and updates the order status.',
          'ACCOUNTS: create sales tax invoices from unbilled GDNs, post bank receipts, review customer ledgers and export aging, stock and Excel reports.',
          'CUSTOMER: use the Customer Portal to place orders for linked customers and track them live. Rates and amounts are hidden by design.'
        ],
        table: {
          head: ['Stage', 'Created by', 'Effect'],
          rows: [
            ['Sales Order', 'COMPANY_ADMIN / CUSTOMER (linked)', 'Records ordered cartons; stock is not changed.'],
            ['GDN / Gate Pass', 'STORE_FG / COMPANY_ADMIN', 'Deducts finished-goods stock and updates order status.'],
            ['Sales Tax Invoice', 'ACCOUNTS / COMPANY_ADMIN', 'Calculates tax and posts the receivable.'],
            ['Bank Receipt', 'ACCOUNTS / COMPANY_ADMIN', 'Posts the payment and reduces the customer balance.']
          ]
        }
      },
      {
        heading: '4. Numbers, stock, tax and ledgers',
        bullets: [
          'Document numbers are generated automatically from a prefix and sequence; never type a voucher number manually. Sequences continue from the last used number.',
          'Stock moves when a GDN is posted. FIFO and aging reports show which batches have been waiting the longest; check stock before dispatch.',
          'Invoices calculate 18% sales tax, 4% further tax and 236G withholding where applicable. Review totals before posting.',
          'Receipts reduce the customer balance. The customer ledger, booker-wise ledger and aging buckets show outstanding amounts.',
          'Use the Dashboard for orders, revenue, fulfilment and recovery; export Ledger CSV or Excel for record keeping.'
        ]
      },
      {
        heading: '5. Common issues',
        table: {
          head: ['Problem', 'Action'],
          rows: [
            ['Auto-Locked (>3 Days)', 'Ask a COMPANY_ADMIN or a user with lock-bypass permission; do not change the voucher date.'],
            ['Permission denied', 'Ask your administrator to update your role permissions.'],
            ['Insufficient stock', 'Reduce cartons or receive stock before dispatch.'],
            ['Blank rates', 'Hidden rates are enabled for your account.'],
            ['Document already has next stage', 'Open the linked invoice, receipt or ledger entry instead of editing the earlier voucher.'],
            ['Desktop offline', 'Check your internet connection, then click Retry Connection.']
          ]
        }
      }
    ]
  },
  ur: {
    title: 'OZONE Enterprise ERP — صارف گائیڈ',
    subtitle: 'COMPANY_ADMIN، STORE_FG، ACCOUNTS اور CUSTOMER صارفین کے لیے روزمرہ ERP طریقہ کار۔',
    sections: [
      {
        heading: '1. روزمرہ کام کا جائزہ',
        paragraphs: [
          'OZONE Enterprise ERP ایک یا کئی کمپنیوں کے لیے سیلز آرڈر، ڈسپیچ، ٹیکس انوائس، رسید، اسٹاک اور کسٹمر لیجر کا انتظام کرتا ہے۔ اسے براؤزر میں یا ونڈوز ڈیسک ٹاپ ایپ کے ذریعے استعمال کریں؛ دونوں ایک ہی ERP کھولتے ہیں۔',
          'دستاویزات کے سلسلے پر عمل کریں: Sales Order → GDN / Gate Pass → Sales Tax Invoice → Bank Receipt → Customer Ledger اور Reports۔ اگلی دستاویز بن جانے کے بعد پچھلا واؤچر صرف پڑھنے کے لیے رہ جاتا ہے۔'
        ],
        bullets: [
          'معیاری کردار: COMPANY_ADMIN، STORE_FG، ACCOUNTS، CUSTOMER۔ ہر کردار صرف اپنی ضرورت کی اسکرینز اور اعمال دیکھتا ہے۔',
          'خودکار دستاویز نمبر، زندہ تیار شدہ اسٹاک، FIFO پر مبنی اسٹاک عمر، حساب شدہ ٹیکس اور A4 پرنٹ کے لیے تیار واؤچرز۔',
          'کسٹمر اپنے منسلک آرڈر Customer Portal سے دیے اور ٹریک کر سکتے ہیں؛ ان اکاؤنٹس میں قیمتیں اور رقم چھپی رہتی ہیں۔'
        ]
      },
      {
        heading: '2. لاگ اِن اور ابتدائی رہنمائی',
        steps: [
          'ERP کا ویب ایڈریس کھولیں یا OZONE Enterprise ERP ڈیسک ٹاپ ایپ چلائیں (انٹرنیٹ کنکشن ضروری ہے؛ آف لائن ہونے پر Retry Connection دبائیں)۔',
          'اپنا Company Code درج کریں۔ کمپنی کی تصدیق خودکار ہوتی ہے۔',
          'صارف نام اور پاس ورڈ درج کریں، پھر Sign in دبائیں۔',
          'CUSTOMER صارف Customer Portal میں آتے ہیں، جبکہ COMPANY_ADMIN، STORE_FG اور ACCOUNTS صارف Dashboard پر آتے ہیں جہاں سائیڈ بار ان کے کردار کے مطابق فلٹر ہوتا ہے۔',
          'سیشن 12 گھنٹے تک رہتا ہے۔ اپنا پاس ورڈ تبدیل کرنے کے لیے Change Password اور مشترکہ کمپیوٹر پر Sign out استعمال کریں۔'
        ]
      },
      {
        heading: '3. ہر کردار کا کام',
        paragraphs: [
          'COMPANY_ADMIN: صارفین، کردار کی اجازتیں، کسٹمر لاگ اِن، منسلک کسٹمرز، چھپی قیمتیں اور واؤچر لاک کا انتظام کریں؛ ہر واؤچر، اسٹاک، کسٹمر، لیجر اور رپورٹ دیکھ یا بنا سکتے ہیں۔',
          'STORE_FG: Sales Orders دیکھیں اور پرنٹ کریں؛ GDN / Gate Pass بنائیں، ایڈٹ کریں، حذف کریں اور پرنٹ کریں۔ GDN پوسٹ ہوتے ہی اسٹاک کم ہوتا ہے اور آرڈر کی اسٹیٹس اپ ڈیٹ ہوتی ہے۔',
          'ACCOUNTS: غیر انوائس شدہ GDN سے Sales Tax Invoice بنائیں، Bank Receipt پوسٹ کریں، کسٹمر لیجر دیکھیں اور aging، اسٹاک و Excel رپورٹس برآمد کریں۔',
          'CUSTOMER: Customer Portal سے منسلک کسٹمرز کے لیے آرڈر دیں اور انہیں لائیو ٹریک کریں۔ قیمتیں اور رقم جان بوجھ کر چھپی رہتی ہیں۔'
        ],
        table: {
          head: ['مرحلہ', 'کس نے بنایا', 'اثر'],
          rows: [
            ['Sales Order', 'COMPANY_ADMIN / CUSTOMER (منسلک)', 'مانگے گئے کارٹن ریکارڈ ہوتے ہیں؛ اسٹاک تبدیل نہیں ہوتا۔'],
            ['GDN / Gate Pass', 'STORE_FG / COMPANY_ADMIN', 'تیار شدہ اسٹاک کم ہوتا ہے اور آرڈر اسٹیٹس اپ ڈیٹ ہوتی ہے۔'],
            ['Sales Tax Invoice', 'ACCOUNTS / COMPANY_ADMIN', 'ٹیکس حساب ہوتا ہے اور receivable پوسٹ ہوتا ہے۔'],
            ['Bank Receipt', 'ACCOUNTS / COMPANY_ADMIN', 'ادائیگی پوسٹ ہوتی ہے اور کسٹمر کا بقایا کم ہوتا ہے۔']
          ]
        }
      },
      {
        heading: '4. نمبر، اسٹاک، ٹیکس اور لیجر',
        bullets: [
          'دستاویز نمبر خودکار طور پر ایک مقررہ سلسلے کے مطابق بنتے ہیں؛ واؤچر نمبر خود نہ لکھیں۔ ترتیب آخری استعمال شدہ نمبر سے آگے بڑھتی ہے۔',
          'GDN پوسٹ ہونے پر اسٹاک حرکت کرتا ہے۔ FIFO اور aging رپورٹس بتاتی ہیں کہ کون سا اسٹاک سب سے زیادہ عرصے سے پڑا ہے؛ ڈسپیچ سے پہلے اسٹاک چیک کریں۔',
          'انوائس میں قابلِ اطلاق 18% سیلز ٹیکس، 4% اضافی ٹیکس اور 236G کٹوتی خودکار حساب ہوتی ہے۔ پوسٹ کرنے سے پہلے کل رقم چیک کریں۔',
          'رسید کسٹمر کا بقایا کم کرتی ہے۔ کسٹمر لیجر، booker وار لیجر اور aging سلیب بقایاجات دکھاتے ہیں۔',
          'Dashboard آرڈرز، آمدنی، تکمیل اور وصولی دکھاتا ہے؛ ریکارڈ کے لیے Ledger CSV یا Excel برآمد کریں۔'
        ]
      },
      {
        heading: '5. عام مسائل',
        table: {
          head: ['مسئلہ', 'حل'],
          rows: [
            ['Auto-Locked (>3 Days)', 'کسی COMPANY_ADMIN یا لاک بائی پاس اجازت والے صارف سے رابطہ کریں؛ واؤچر کی تاریخ تبدیل نہ کریں۔'],
            ['Permission denied', 'ایڈمن سے اپنے کردار کی اجازتیں اپ ڈیٹ کروائیں۔'],
            ['Insufficient stock', 'کارٹن کم کریں یا ڈسپیچ سے پہلے اسٹاک وصول کریں۔'],
            ['Blank rates', 'آپ کے اکاؤنٹ پر چھپی قیمتیں فعال ہیں۔'],
            ['دستاویز کا اگلا مرحلہ موجود ہے', 'پچھلے واؤچر میں ترمیم کے بجائے منسلک انوائس، رسید یا لیجر کھولیں۔'],
            ['Desktop offline', 'انٹرنیٹ چیک کریں، پھر Retry Connection دبائیں۔']
          ]
        }
      }
    ]
  }
}

const BRAND = 'Syed Shoaib Ali Shah Bukhari (Bukharihub) • © 2026 All Rights Reserved'

function GuideContent({ lang }: { lang: Lang }) {
  const data = guide[lang]
  const isUrdu = lang === 'ur'
  return (
    <div dir={isUrdu ? 'rtl' : 'ltr'} lang={isUrdu ? 'ur-PK' : 'en'} className={`space-y-5 ${isUrdu ? 'guide-urdu text-right' : ''}`}>
      <div>
        <h2 className="text-base font-bold text-cyan-50">{data.title}</h2>
        <p className="mt-1 text-[11px] text-slate-400">{data.subtitle}</p>
        <p className="mt-2 text-[11px] font-semibold text-cyan-300">{BRAND}</p>
      </div>
      {data.sections.map((section) => (
        <section key={section.heading} className="glass-static rounded-xl p-4">
          <h3 className="text-sm font-bold text-cyan-100">{section.heading}</h3>
          {section.paragraphs?.map((paragraph) => <p key={paragraph} className="mt-2 text-xs text-slate-300">{paragraph}</p>)}
          {section.bullets && (
            <ul className="mt-2 list-disc space-y-1 ps-5 text-xs text-slate-300">
              {section.bullets.map((bullet) => <li key={bullet}>{bullet}</li>)}
            </ul>
          )}
          {section.steps && (
            <ol className="mt-2 list-decimal space-y-1 ps-5 text-xs text-slate-300">
              {section.steps.map((step) => <li key={step}>{step}</li>)}
            </ol>
          )}
          {section.table && (
            <div className="app-scroll mt-3 overflow-x-auto">
              <table className="w-full min-w-[560px] border-collapse text-start text-[11px]">
                <thead><tr className="table-head">{section.table.head.map((head) => <th key={head} className="border border-cyan-400/20 px-2 py-1">{head}</th>)}</tr></thead>
                <tbody>{section.table.rows.map((row) => (
                  <tr key={row[0]} className="table-row">{row.map((cell, index) => <td key={`${row[0]}-${index}`} className="border border-cyan-400/15 px-2 py-1 align-top">{cell}</td>)}</tr>
                ))}</tbody>
              </table>
            </div>
          )}
        </section>
      ))}
    </div>
  )
}

export function UserGuide() {
  const { session, showPrint } = useApp()
  const [isOpen, setIsOpen] = useState(false)
  const [lang, setLang] = useState<Lang>('en')
  const isUrdu = lang === 'ur'

  const closeGuide = () => setIsOpen(false)

  useEffect(() => {
    if (!isOpen) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') closeGuide()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [isOpen])

  useEffect(() => {
    if (!isOpen) return
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => { document.body.style.overflow = previousOverflow }
  }, [isOpen])

  if (!session) return null

  const printable = (
    <div dir={isUrdu ? 'rtl' : 'ltr'} lang={isUrdu ? 'ur-PK' : 'en'} className={`guide-print ${isUrdu ? 'guide-urdu text-right' : ''}`} style={{ background: '#fff', color: '#000' }}>
      <GuideContent lang={lang} />
    </div>
  )

  return (
    <>
      <Button variant="ghost" onClick={() => setIsOpen((value) => !value)} aria-label="Open user guide" aria-expanded={isOpen}>
        <BookOpen className="h-3.5 w-3.5" /> <span className="hidden sm:inline">User Guide</span>
      </Button>
      {isOpen && typeof document !== 'undefined' && createPortal(
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-[#020617]/80 p-3 backdrop-blur-sm sm:p-5" onClick={closeGuide}>
          <div role="dialog" aria-modal="true" aria-label="User Guide / صارف گائیڈ" onClick={(event) => event.stopPropagation()} className="glass-panel flex max-h-[92vh] w-full max-w-6xl flex-col overflow-hidden rounded-2xl bg-[#0f172a]">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-cyan-400/20 bg-slate-950/95 px-4 py-3">
              <h2 className="min-w-0 truncate text-sm font-bold text-cyan-50">User Guide / صارف گائیڈ</h2>
              <div className="flex items-center gap-2">
                <div className="flex items-center rounded-lg border border-cyan-400/30 bg-slate-900/85 p-0.5" aria-label="Guide language">
                  <button type="button" onClick={() => setLang('en')} aria-pressed={!isUrdu} className={`rounded-md px-2.5 py-1 text-[11px] font-semibold transition ${!isUrdu ? 'bg-cyan-400/20 text-cyan-100' : 'text-slate-400 hover:text-cyan-100'}`}>English</button>
                  <button type="button" onClick={() => setLang('ur')} aria-pressed={isUrdu} className={`rounded-md px-2.5 py-1 text-[11px] font-semibold transition ${isUrdu ? 'bg-cyan-400/20 text-cyan-100' : 'text-slate-400 hover:text-cyan-100'}`}>اردو</button>
                </div>
                <Button variant="ghost" onClick={closeGuide} aria-label="Close user guide" className="px-2"><X className="h-4 w-4" /></Button>
              </div>
            </div>
            <div className="flex items-center justify-end border-b border-cyan-400/15 bg-slate-950/70 px-4 py-2">
              <Button variant="secondary" onClick={() => showPrint(printable)}><Printer className="h-3.5 w-3.5" /> Print / Save PDF</Button>
            </div>
            <div className="app-scroll flex-1 overflow-auto p-4">
              <GuideContent lang={lang} />
            </div>
          </div>
        </div>,
        document.body
      )}
    </>
  )
}
