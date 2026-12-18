import { defineConfig } from 'vite';
import { resolve } from 'path';

export default defineConfig({
  server: {
    port: 3000,
    open: false
  },
  build: {
    rollupOptions: {
      input: {
        main: resolve(__dirname, 'index.html'),
        quote: resolve(__dirname, 'quote.html'),
        wholeLife: resolve(__dirname, 'whole-life-policies.html'),
        noMedicalExam: resolve(__dirname, 'no-medical-exam.html'),
        careers: resolve(__dirname, 'careers.html'),
        carriers: resolve(__dirname, 'carriers.html'),
        aboutUs: resolve(__dirname, 'about-us.html'),
        privacyPolicy: resolve(__dirname, 'privacy-policy.html'),
        termsOfUse: resolve(__dirname, 'terms-of-use.html'),
        howLifeInsuranceWorks: resolve(__dirname, 'how-life-insurance-works.html'),
        thankYou: resolve(__dirname, 'thank-you.html'),
        leads: resolve(__dirname, 'leads.html'),
        calculator: resolve(__dirname, 'calculator.html'),
        card: resolve(__dirname, 'card.html'),
        jamesLange: resolve(__dirname, 'james-lange.html'),
        jameslange: resolve(__dirname, 'jameslange.html'),
        myPolicy: resolve(__dirname, 'my-policy.html')
      }
    }
  }
});
