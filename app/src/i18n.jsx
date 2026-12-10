import { createContext, useContext, useEffect, useState } from 'react';
import { setCurrency } from './store.js';

const dict = {
  ar: {
    signInTitle: 'تسجيل الدخول',
    welcome: 'مرحبا بك في دفتر',
    intro: 'نظام لإدارة الفواتير والإشعارات بين البائع والمشتري بصيغة إلكترونية منظمة.',
    back: 'العودة',
    loginTo: 'الدخول إلى',
    mainPanel: 'اللوحة الرئيسية',
    paymentGate: 'بوابة الدفع',
    phone: 'رقم الجوال',
    phonePh: 'أدخل رقم الجوال...',
    password: 'كلمة المرور',
    passwordPh: 'أدخل كلمة المرور ...',
    remember: 'تذكرني',
    forgot: 'نسيت كلمة المرور ؟',
    signIn: 'تسجيل الدخول',
    byEmail: 'تسجيل الدخول عن طريق الإيميل',
    byPhone: 'تسجيل الدخول عن طريق الجوال',
    email: 'البريد الإلكتروني',
    emailPh: 'أدخل البريد الإلكتروني...',
    noAccount: 'ليس لديك حساب ؟',
    createAccount: 'إنشاء حساب جديد',
    arabic: 'العربية',
    english: 'English',
    dashboard: 'اللوحة الرئيسية',
    search: 'بحث…',
    searchAll: 'ابحث في كل شيء…',
    searchPages: 'صفحات',
    searchRecords: 'سجلات',
    searchNoResults: 'لا نتائج لـ',
    searchHint: 'Enter للفتح · Esc للإغلاق',
    results: 'نتيجة',
    add: 'إضافة',
    edit: 'تعديل',
    view: 'عرض',
    del: 'حذف',
    export: 'تصدير',
    print: 'طباعة',
    save: 'حفظ',
    cancel: 'إلغاء',
    backToList: 'عودة للقائمة',
    all: 'الكل',
    status: 'الحالة',
    actions: 'إجراءات',
    rows: 'سجل',
    pageWord: 'صفحة',
    ofWord: 'من',
    noResults: 'لا توجد نتائج مطابقة.',
    confirmDelete: 'هل تريد الحذف؟ لا يمكن التراجع.',
    saved: 'تم الحفظ بنجاح',
    deleted: 'تم الحذف',
    required: 'هذا الحقل مطلوب',
    account: 'حسابي',
    profile: 'الملف الشخصي',
    logout: 'تسجيل الخروج',
    notifications: 'الإشعارات',
    markAllRead: 'تعليم الكل كمقروء',
    noNotifications: 'لا توجد إشعارات — كل شيء تحت السيطرة.',
    notificationsUnavailable: 'تعذّر تحميل الإشعارات.',
    unreadNotifications: 'إشعارات غير مقروءة',
    overview: 'نظرة عامة',
    pages: 'الصفحات',
    newRecord: 'سجل جديد',
    editRecord: 'تعديل السجل',
    detail: 'تفاصيل السجل',
    reset: 'إعادة البيانات التجريبية',
    resetDone: 'أُعيدت البيانات التجريبية',
    totals: 'إجمالي السجلات',
    filters: 'تصفية',
    sort: 'ترتيب',
    nothingHere: 'لا توجد سجلات بعد — أضف أول سجل.',
    quickActions: 'إجراءات سريعة',
    newInvoice: 'فاتورة جديدة',
    newCustomer: 'عميل جديد',
    addProduct: 'منتج جديد',
    recentInvoices: 'أحدث الفواتير',
    revenue: 'الإيرادات مقابل المصروفات',
    byStatus: 'الفواتير حسب الحالة',
    topCustomers: 'أعلى العملاء',
    thisMonth: 'هذا الشهر',
    openSettings: 'الإعدادات',
    help: 'الدعم',
    changeBranches: 'الفروع',
    signedInAs: 'مسجل الدخول',
    signUp: 'إنشاء حساب جديد',
    dashboardTitle: 'لوحة التحكم',
    reportsTitle: 'التقارير',
  },
  en: {
    signInTitle: 'Sign in',
    welcome: 'Welcome to Daftar',
    intro: 'An organised way to exchange invoices and debit or credit notes between buyer and seller.',
    back: 'Back',
    loginTo: 'Sign in to',
    mainPanel: 'Main panel',
    paymentGate: 'Payment gateway',
    phone: 'Mobile number',
    phonePh: 'Enter mobile number…',
    password: 'Password',
    passwordPh: 'Enter your password…',
    remember: 'Remember me',
    forgot: 'Forgot password?',
    signIn: 'Sign in',
    byEmail: 'Sign in with e-mail',
    byPhone: 'Sign in with mobile',
    email: 'E-mail',
    emailPh: 'Enter your e-mail…',
    noAccount: 'No account yet?',
    createAccount: 'Create account',
    arabic: 'العربية',
    english: 'English',
    dashboard: 'Dashboard',
    search: 'Search…',
    searchAll: 'Search everything…',
    searchPages: 'Pages',
    searchRecords: 'Records',
    searchNoResults: 'No results for',
    searchHint: 'Enter to open · Esc to close',
    results: 'results',
    add: 'Add',
    edit: 'Edit',
    view: 'View',
    del: 'Delete',
    export: 'Export',
    print: 'Print',
    save: 'Save',
    cancel: 'Cancel',
    backToList: 'Back to list',
    all: 'All',
    status: 'Status',
    actions: 'Actions',
    rows: 'rows',
    pageWord: 'Page',
    ofWord: 'of',
    noResults: 'No matching results.',
    confirmDelete: 'Delete this record? This cannot be undone.',
    saved: 'Saved',
    deleted: 'Deleted',
    required: 'This field is required',
    account: 'Account',
    profile: 'Profile',
    logout: 'Sign out',
    notifications: 'Notifications',
    markAllRead: 'Mark all read',
    noNotifications: 'No notifications — all clear.',
    notificationsUnavailable: 'Notifications could not be loaded.',
    unreadNotifications: 'Unread notifications',
    overview: 'Overview',
    pages: 'Pages',
    newRecord: 'New record',
    editRecord: 'Edit record',
    detail: 'Record details',
    reset: 'Reset sample data',
    resetDone: 'Sample data restored',
    totals: 'Total records',
    filters: 'Filters',
    sort: 'Sort',
    nothingHere: 'Nothing here yet — add the first record.',
    quickActions: 'Quick actions',
    newInvoice: 'New invoice',
    newCustomer: 'New customer',
    addProduct: 'New product',
    recentInvoices: 'Recent invoices',
    revenue: 'Revenue against expenses',
    byStatus: 'Invoices by status',
    topCustomers: 'Top customers',
    thisMonth: 'This month',
    openSettings: 'Settings',
    help: 'Support',
    changeBranches: 'Branches',
    signedInAs: 'Signed in',
    signUp: 'Create account',
    dashboardTitle: 'Dashboard',
    reportsTitle: 'Reports',
  },
};

const LangContext = createContext({ lang: 'ar', setLang: () => {}, t: (k) => k, isAr: true });

export function LangProvider({ children }) {
  const [lang, setLangState] = useState(() => {
    let start = 'ar';
    try {
      start = localStorage.getItem('fatoorah-rebuild:lang') || 'ar';
    } catch (e) {
      start = 'ar';
    }
    // Set the currency before the first screen paints, so an English screen
    // never flashes an Arabic riyal mark.
    setCurrency(start === 'ar' ? 'ر.س' : 'SAR');
    return start;
  });

  useEffect(() => {
    document.documentElement.lang = lang;
    document.documentElement.dir = lang === 'ar' ? 'rtl' : 'ltr';
    setCurrency(lang === 'ar' ? 'ر.س' : 'SAR');
    try {
      localStorage.setItem('fatoorah-rebuild:lang', lang);
    } catch (e) {
      /* ignore */
    }
  }, [lang]);

  const setLang = (next) => setLangState(next === 'en' ? 'en' : 'ar');
  const t = (key) => dict[lang][key] ?? dict.ar[key] ?? key;
  return (
    <LangContext.Provider value={{ lang, setLang, t, isAr: lang === 'ar' }}>{children}</LangContext.Provider>
  );
}

export const useLang = () => useContext(LangContext);
