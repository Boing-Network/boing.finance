import React from 'react';
import { Helmet } from 'react-helmet-async';
import { useParams, Link } from 'react-router-dom';

const HelpArticle = () => {
  const { articleId } = useParams();

  // Define all help articles with factual content
  const articles = {
    'connect-wallet': {
      title: 'Connect your wallet',
      category: 'Getting started',
      content: `
        <p>Open Boing Express on the public testnet (chain ID 6913). In Finance choose Connect wallet and select Boing Express. Check the site and account in the wallet before approving access.</p>
        <p>Connecting shares your public address. Review each transaction separately. Never paste a recovery phrase or private key into Finance. EVM and Solana wallets are for LI.FI routes on Bridge.</p>
      `
    },
    'first-swap': {
      title: 'Make your first swap',
      category: 'Getting started',
      content: `
        <p>Connect Boing Express and request test BOING from the <a href="https://boing.network/faucet/">public faucet</a>. Testnet balances have no monetary value and may reset. Mainnet beta is postponed.</p>
        <p>On Swap pick a pair with an existing pool. Enter a small amount and leave BOING for fees. Review the minimum received, price impact and fees before signing. If prompted, check the token approval separately. Follow the transaction link to Boing Observer.</p>
      `
    },
    'network-switching': {
      title: 'Choose the right network',
      category: 'Getting started',
      content: `
        <p>Swap and Pools use Boing public testnet (6913). Check the account and chain in Boing Express. Changing a network in another wallet does not transfer funds.</p>
        <p>For an external route open Bridge and choose Other chains (LI.FI). Check both networks and the receiving address. These routes can involve real funds.</p>
      `
    },
    'swap-tokens': {
      title: 'Swap tokens',
      category: 'Trading',
      content: `
        <p>Choose the assets on Swap and verify token addresses. Native BOING has 18 decimals. Many test tokens use whole units, so small orders may round down. A missing pool means there is no direct trade for the pair.</p>
        <p>Review the quoted fee, price impact and minimum output. Slippage tolerance sets how much the quote may change. If the trade needs a token approval, verify its amount and recipient before signing. Check the swap result in Observer.</p>
      `
    },
    'liquidity-pools': {
      title: 'Add or remove liquidity',
      category: 'Trading',
      content: `
        <p>Connect Boing Express, open Pools and select the pair. Check both asset addresses, the reserves and the required amounts. For a new pair use Create pool and review the starting ratio carefully.</p>
        <p>Review the pool share and minimum amounts, then sign any required approvals and the liquidity transaction. To exit, choose your position and the share to remove. The ratio of assets you receive can differ from your deposit.</p>
      `
    },
    'price-impact': {
      title: 'Price impact',
      category: 'Trading',
      content: `
        <p>Price impact is the change caused by your own trade against the pool reserves. Larger trades relative to reserves generally move the price further. Whole-unit rounding can also reduce the amount received.</p>
        <p>Compare a smaller quote and check minimum received. Raising slippage tolerance permits a worse execution price and does not add liquidity.</p>
      `
    },
    'bridge-tokens': {
      title: 'How to bridge',
      category: 'Bridge',
      content: `
        <p>For Other chains (LI.FI), choose a source and destination, connect the appropriate EVM or Solana wallet and verify the receiving address. Review the full quote before signing. External chains can use real assets.</p>
        <p>BOING is outside LI.FI routes. The separate Boing ↔ Base panel reports native testnet bridge status. Protocol activation alone does not guarantee an available transfer route.</p>
      `
    },
    'bridge-fees': {
      title: 'Bridge fees and timing',
      category: 'Bridge',
      content: `
        <p>Read the current LI.FI quote for the platform fee, route costs and expected amount received. Keep enough native currency on the sending network for gas.</p>
        <p>Completion depends on the networks and provider. Check the transfer status and source transaction before retrying a delayed route.</p>
      `
    },
    'bridge-security': {
      title: 'Bridge safety',
      category: 'Bridge',
      content: `
        <p>Review destination address, token contract, provider and minimum output. Cross-chain routes depend on third parties and can fail or be delayed. Never sign an unexpected approval.</p>
        <p>Boing testnet tokens have no monetary value. A route on another network can move real funds. Do not send funds directly to a bridge contract based on a status message.</p>
      `
    },
    'failed-transactions': {
      title: 'Failed transactions',
      category: 'Troubleshooting',
      content: `
        <p>Check the hash in <a href="https://boing.observer/">Boing Observer</a>. Pending and failed are different states. A quiet testnet may have gaps between blocks. If you see a pending transaction, check again before resubmitting.</p>
        <p>Check your balance for fees, the active account and network, token approvals and quote expiry. Refresh the quote if the pool changed. For an external bridge transfer use the route tracker.</p>
      `
    },
    'high-gas-fees': {
      title: 'Understand network fees',
      category: 'Troubleshooting',
      content: `
        <p>Review the network fee and any optional priority tip in Boing Express. Keep BOING available for both approval and swap transactions. A pool fee and price impact are separate from gas.</p>
        <p>On Bridge, external gas costs depend on the source chain. Check the current quote and wallet estimate before signing.</p>
      `
    },
    'token-not-found': {
      title: 'Find a token',
      category: 'Troubleshooting',
      content: `
        <p>Search Swap by name, symbol or the full token address. Verify its identity in Observer. Anyone can use a familiar name or symbol.</p>
        <p>A token can exist without a pool. Check Pools for liquidity. Tokens on another network do not automatically appear on Boing.</p>
      `
    },
    'wallet-security': {
      title: 'Wallet Security Best Practices',
      category: 'Security',
      content: `
        <h2>Protecting Your Wallet and Funds</h2>
        <p>Essential security practices to keep your wallet and digital assets safe when using boing.finance.</p>
        
        <h3>Wallet Security Fundamentals</h3>
        <ul>
          <li><strong>Never share seed phrases:</strong> Keep recovery phrases private</li>
          <li><strong>Use hardware wallets:</strong> Best security for large amounts</li>
          <li><strong>Enable 2FA:</strong> Two-factor authentication when available</li>
          <li><strong>Regular backups:</strong> Secure backup of wallet data</li>
        </ul>
        
        <h3>Safe Connection Practices</h3>
        <ul>
          <li><strong>Verify URLs:</strong> Always check you're on the official boing.finance site</li>
          <li><strong>Bookmark official site:</strong> Use bookmarks to avoid phishing</li>
          <li><strong>Check SSL certificates:</strong> Ensure secure connections</li>
          <li><strong>Be wary of links:</strong> Don't click suspicious links in emails/DMs</li>
        </ul>
        
        <h3>Transaction Security</h3>
        <ul>
          <li><strong>Double-check addresses:</strong> Verify recipient addresses before sending</li>
          <li><strong>Start small:</strong> Test with small amounts first</li>
          <li><strong>Review transaction details:</strong> Check amounts and fees</li>
          <li><strong>Use trusted networks:</strong> Avoid public WiFi for transactions</li>
        </ul>
        
        <h3>Smart Contract Interactions</h3>
        <ul>
          <li><strong>Verify contracts:</strong> Check contract addresses on explorers</li>
          <li><strong>Understand permissions:</strong> Know what you're approving</li>
          <li><strong>Revoke unused approvals:</strong> Regularly clean up permissions</li>
          <li><strong>Monitor for suspicious activity:</strong> Watch for unexpected transactions</li>
        </ul>
        
        <h3>Recognizing Scams</h3>
        <ul>
          <li><strong>Fake websites:</strong> Check URLs carefully</li>
          <li><strong>Phishing emails:</strong> Don't click links in suspicious emails</li>
          <li><strong>Fake support:</strong> Official support never asks for seed phrases</li>
          <li><strong>Pump and dump schemes:</strong> Be wary of "guaranteed" returns</li>
        </ul>
        
        <h3>Recovery and Backup</h3>
        <ul>
          <li><strong>Secure seed phrase storage:</strong> Use metal backups for important wallets</li>
          <li><strong>Multiple backups:</strong> Store in different secure locations</li>
          <li><strong>Test recovery:</strong> Practice restoring from backup</li>
          <li><strong>Emergency contacts:</strong> Share recovery info with trusted contacts</li>
        </ul>
        
        <h3>boing.finance Security</h3>
        <ul>
          <li>All contracts are verified on blockchain explorers</li>
          <li>No admin keys or backdoors in user funds</li>
          <li>Open source smart contracts</li>
          <li>Regular security assessments planned</li>
        </ul>
        
        <p><em>Note: As a solo-founder project, we're seeking funding to implement professional security audits and enhance platform security measures.</em></p>
      `
    },
    'avoid-scams': {
      title: 'Avoiding Scams and Phishing',
      category: 'Security',
      content: `
        <h2>Protecting Yourself from DeFi Scams</h2>
        <p>How to identify and avoid common scams and phishing attempts in the DeFi space.</p>
        
        <h3>Common DeFi Scams</h3>
        <ul>
          <li><strong>Fake token launches:</strong> Fraudulent token sales</li>
          <li><strong>Rug pulls:</strong> Developers abandoning projects</li>
          <li><strong>Honeypot contracts:</strong> Tokens you can buy but not sell</li>
          <li><strong>Fake airdrops:</strong> Scams disguised as free token distributions</li>
        </ul>
        
        <h3>Phishing Attacks</h3>
        <ul>
          <li><strong>Fake websites:</strong> Sites that look like legitimate platforms</li>
          <li><strong>Malicious links:</strong> Links in emails or messages</li>
          <li><strong>Social engineering:</strong> Manipulation to reveal sensitive info</li>
          <li><strong>Fake support:</strong> Scammers posing as customer service</li>
        </ul>
        
        <h3>Red Flags to Watch For</h3>
        <ul>
          <li><strong>Unrealistic promises:</strong> "Guaranteed" high returns</li>
          <li><strong>Urgency tactics:</strong> Pressure to act quickly</li>
          <li><strong>Poor grammar/spelling:</strong> Unprofessional communication</li>
          <li><strong>Unverified contracts:</strong> No audit or verification</li>
        </ul>
        
        <h3>Protecting Against Phishing</h3>
        <ul>
          <li><strong>Bookmark official sites:</strong> Use bookmarks, not links</li>
          <li><strong>Check URLs carefully:</strong> Look for typos or suspicious domains</li>
          <li><strong>Verify SSL certificates:</strong> Ensure secure connections</li>
          <li><strong>Never share seed phrases:</strong> Legitimate services never ask</li>
        </ul>
        
        <h3>Smart Contract Safety</h3>
        <ul>
          <li><strong>Verify contracts:</strong> Check on blockchain explorers</li>
          <li><strong>Read the code:</strong> Understand what you're interacting with</li>
          <li><strong>Check for audits:</strong> Look for professional security audits</li>
          <li><strong>Start small:</strong> Test with minimal amounts</li>
        </ul>
        
        <h3>Due Diligence Checklist</h3>
        <ul>
          <li>Research the team and project thoroughly</li>
          <li>Check for official social media presence</li>
          <li>Look for community discussions and reviews</li>
          <li>Verify token contract addresses</li>
          <li>Check liquidity and trading volume</li>
        </ul>
        
        <h3>What to Do If Scammed</h3>
        <ul>
          <li>Stop all interactions immediately</li>
          <li>Revoke token approvals if possible</li>
          <li>Report to relevant authorities</li>
          <li>Warn others in the community</li>
          <li>Contact support if it involves boing.finance</li>
        </ul>
        
        <h3>boing.finance Official Channels</h3>
        <ul>
          <li>Website: Always use official boing.finance domain</li>
          <li>Support: support@boing.finance (never share seed phrases)</li>
          <li>No official social media yet (seeking funding for expansion)</li>
        </ul>
      `
    },
    'private-keys': {
      title: 'Protecting Your Private Keys',
      category: 'Security',
      content: `
        <h2>Private Key and Seed Phrase Security</h2>
        <p>Essential practices for protecting your private keys and seed phrases when using DeFi platforms.</p>
        
        <h3>Understanding Private Keys</h3>
        <p>Private keys are cryptographic keys that control access to your wallet and funds. They must be kept secure at all times.</p>
        
        <h3>Seed Phrase Security</h3>
        <ul>
          <li><strong>Never share:</strong> Keep seed phrases completely private</li>
          <li><strong>Physical storage:</strong> Write down, don't store digitally</li>
          <li><strong>Multiple copies:</strong> Store in different secure locations</li>
          <li><strong>Metal backups:</strong> Use fire/water resistant storage</li>
        </ul>
        
        <h3>Best Practices for Storage</h3>
        <ul>
          <li><strong>Avoid screenshots:</strong> Don't save seed phrases as images</li>
          <li><strong>No cloud storage:</strong> Never store in cloud services</li>
          <li><strong>Secure locations:</strong> Use safes or secure storage</li>
          <li><strong>Trusted contacts:</strong> Share with trusted family members</li>
        </ul>
        
        <h3>Hardware Wallet Benefits</h3>
        <ul>
          <li>Private keys never leave the device</li>
          <li>Physical confirmation required for transactions</li>
          <li>Protection against malware and keyloggers</li>
          <li>Best security for significant amounts</li>
        </ul>
        
        <h3>Recognizing Key Theft Attempts</h3>
        <ul>
          <li><strong>Fake support requests:</strong> Never share keys with "support"</li>
          <li><strong>Phishing websites:</strong> Fake sites asking for keys</li>
          <li><strong>Social engineering:</strong> Manipulation to reveal keys</li>
          <li><strong>Malware:</strong> Software that steals keys</li>
        </ul>
        
        <h3>Recovery Planning</h3>
        <ul>
          <li><strong>Test recovery:</strong> Practice restoring from seed phrase</li>
          <li><strong>Emergency contacts:</strong> Share recovery info securely</li>
          <li><strong>Multiple wallets:</strong> Don't put all funds in one wallet</li>
          <li><strong>Regular backups:</strong> Update backups when needed</li>
        </ul>
        
        <h3>Wallet Security Features</h3>
        <ul>
          <li><strong>Password protection:</strong> Strong passwords for wallet access</li>
          <li><strong>Biometric security:</strong> Use fingerprint/face ID when available</li>
          <li><strong>Auto-lock:</strong> Enable automatic wallet locking</li>
          <li><strong>Transaction limits:</strong> Set limits for large transactions</li>
        </ul>
        
        <h3>What Never to Do</h3>
        <ul>
          <li>Never share seed phrases or private keys</li>
          <li>Don't enter keys on suspicious websites</li>
          <li>Avoid storing keys in unencrypted files</li>
          <li>Don't take photos of seed phrases</li>
          <li>Never send keys via email or messaging</li>
        </ul>
        
        <h3>Emergency Procedures</h3>
        <ul>
          <li>If keys are compromised, transfer funds immediately</li>
          <li>Create new wallet with fresh seed phrase</li>
          <li>Update all connected services</li>
          <li>Monitor for unauthorized transactions</li>
        </ul>
      `
    },
    shortcuts: {
      title: 'Keyboard Shortcuts',
      category: 'Keyboard Shortcuts',
      content: `
        <h2>Keyboard Shortcuts</h2>
        <p>boing.finance supports a few keyboard helpers for faster navigation.</p>
        <h3>Global</h3>
        <ul>
          <li><strong>Escape (Esc)</strong> — Close the active modal, dropdown, or menu</li>
          <li><strong>Tab / Shift+Tab</strong> — Move focus between interactive controls</li>
          <li><strong>Enter / Space</strong> — Activate the focused button or link</li>
        </ul>
        <h3>Tips</h3>
        <ul>
          <li>Use Esc first when a dialog is open so focus returns to the page</li>
          <li>If a control is not reachable by keyboard, report it via Bug Report</li>
        </ul>
      `
    }
  };

  const article = articles[articleId];

  if (!article) {
    return (
      <>
        <Helmet>
          <title>Article Not Found - boing.finance Help Center</title>
        </Helmet>
        <div className="relative w-full min-w-0" style={{ color: 'var(--text-primary)' }}>
          <div className="container mx-auto px-4 py-8">
            <div className="max-w-4xl mx-auto text-center">
              <h1 className="text-4xl font-bold mb-4" style={{ color: 'var(--text-primary)' }}>Article Not Found</h1>
              <p className="text-xl mb-8" style={{ color: 'var(--text-secondary)' }}>The requested help article could not be found.</p>
              <Link
                to="/help-center"
                className="inline-block px-6 py-3 rounded-lg transition-colors bg-cyan-600 hover:bg-cyan-500 text-white font-medium"
              >
                Return to Help Center
              </Link>
            </div>
          </div>
        </div>
      </>
    );
  }

  return (
    <>
      <Helmet>
        <title>{article.title} - boing.finance Help Center</title>
        <meta name="description" content={`${article.title} - Help article for boing.finance ${article.category.toLowerCase()}`} />
      </Helmet>
      
      <div className="relative w-full min-w-0" style={{ color: 'var(--text-primary)' }}>
        <div className="container mx-auto px-4 py-8">
          <div className="max-w-4xl mx-auto">
            {/* Breadcrumb */}
            <nav className="mb-8">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm" style={{ color: 'var(--text-tertiary)' }}>
                <Link to="/" className="hover:text-cyan-300 transition-colors">Home</Link>
                <span>›</span>
                <Link to="/help-center" className="hover:text-cyan-300 transition-colors">Help Center</Link>
                <span>›</span>
                <span style={{ color: 'var(--text-secondary)' }}>{article.category}</span>
                <span>›</span>
                <span style={{ color: 'var(--text-primary)' }}>{article.title}</span>
              </div>
            </nav>

            {/* Article Header */}
            <div className="mb-8">
              <div className="text-sm text-cyan-400 mb-2">{article.category}</div>
              <h1 className="text-4xl font-bold mb-4" style={{ color: 'var(--text-primary)' }}>{article.title}</h1>
            </div>

            {/* Article Content */}
            <div className="rounded-lg p-8 border mb-8" style={{ backgroundColor: 'var(--bg-card)', borderColor: 'var(--border-color)' }}>
              <div 
                className="prose prose-invert max-w-none"
                dangerouslySetInnerHTML={{ __html: article.content }}
              />
            </div>

            {/* Navigation */}
            <div className="flex flex-col sm:flex-row justify-between items-stretch sm:items-center gap-3">
              <Link
                to="/help-center"
                className="text-center px-6 py-3 rounded-lg transition-colors border border-border hover:bg-[var(--bg-tertiary)]"
                style={{ color: 'var(--text-primary)' }}
              >
                ← Back to Help Center
              </Link>
              <Link
                to="/contact-us"
                className="text-center px-6 py-3 rounded-lg transition-colors bg-cyan-600 hover:bg-cyan-500 text-white font-medium"
              >
                Contact Support →
              </Link>
            </div>
          </div>
        </div>
      </div>
    </>
  );
};

export default HelpArticle;
