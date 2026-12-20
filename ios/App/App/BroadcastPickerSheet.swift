#if os(iOS) && !targetEnvironment(macCatalyst) && canImport(LiveKit)
import Capacitor
import ReplayKit
import UIKit

struct SheetStrings: Sendable {
    let title, body, caption, cancel, retry: String

    init(_ call: CAPPluginCall) {
        let strings = call.getObject("strings")
        let str = { (key: String, fallback: String) in
            MindRoomScreenSharePlugin.nonEmpty(strings?[key] as? String) ?? fallback
        }
        title = str("title", "Share entire screen")
        body = str("body", "Everything on your screen, including notifications and other apps, will be visible to the call.")
        caption = str("caption", "Tap the button above, then tap Start Broadcast.")
        cancel = str("cancel", "Cancel")
        retry = str("retry", "Share again")
    }
}

final class BroadcastPickerSheetController: UIViewController, UIAdaptivePresentationControllerDelegate {
    private let strings: SheetStrings
    private let onCancel: @MainActor () -> Void
    private let onUnavailable: @MainActor () -> Void
    private let opensAutomatically: Bool
    private let preparePicker: @MainActor () -> Bool
    private let pickerView = RPSystemBroadcastPickerView(frame: CGRect(x: 0, y: 0, width: 72, height: 72))
    private lazy var captionLabel = Self.makeLabel(
        strings.caption, font: .preferredFont(forTextStyle: .footnote), color: .secondaryLabel)
    private var didAutoTrigger = false
    private var didFinish = false

    init(strings: SheetStrings, opensAutomatically: Bool = true, preparePicker: @escaping @MainActor () -> Bool,
         onUnavailable: (@MainActor () -> Void)? = nil, onCancel: @escaping @MainActor () -> Void) {
        self.strings = strings
        self.onCancel = onCancel
        self.onUnavailable = onUnavailable ?? onCancel
        self.opensAutomatically = opensAutomatically
        self.preparePicker = preparePicker
        super.init(nibName: nil, bundle: nil)
        modalPresentationStyle = .pageSheet
        sheetPresentationController?.detents = [.medium()]
        sheetPresentationController?.prefersGrabberVisible = true
        presentationController?.delegate = self
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    private static func makeLabel(_ text: String, font: UIFont, color: UIColor = .label) -> UILabel {
        let label = UILabel()
        label.text = text
        label.font = font
        label.textColor = color
        label.adjustsFontForContentSizeCategory = true
        label.textAlignment = .center
        label.numberOfLines = 0
        return label
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground

        let titleLabel = Self.makeLabel(
            strings.title,
            font: UIFontMetrics(forTextStyle: .title2).scaledFont(for: .systemFont(ofSize: 22, weight: .bold)))
        let bodyLabel = Self.makeLabel(
            strings.body, font: .preferredFont(forTextStyle: .subheadline), color: .secondaryLabel)

        let backdrop = UIView()
        backdrop.translatesAutoresizingMaskIntoConstraints = false
        backdrop.backgroundColor = UIColor { traits in
            traits.userInterfaceStyle == .dark
                ? UIColor.white.withAlphaComponent(0.88)
                : UIColor.tintColor.withAlphaComponent(0.15)
        }
        backdrop.layer.cornerRadius = 36
        backdrop.clipsToBounds = true

        pickerView.preferredExtension = "chat.mindroom.app.broadcast"
        pickerView.showsMicrophoneButton = false
        pickerView.tintColor = .tintColor
        pickerView.translatesAutoresizingMaskIntoConstraints = false
        backdrop.addSubview(pickerView)

        var cancelConfig = UIButton.Configuration.plain()
        cancelConfig.title = strings.cancel
        let cancelButton = UIButton(
            configuration: cancelConfig, primaryAction: UIAction { [weak self] _ in self?.handleCancel() })

        let stack = UIStackView(arrangedSubviews: [titleLabel, bodyLabel, backdrop, captionLabel, cancelButton])
        stack.axis = .vertical
        stack.alignment = .center
        stack.spacing = 16
        stack.setCustomSpacing(24, after: bodyLabel)
        stack.setCustomSpacing(20, after: captionLabel)
        stack.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(stack)

        let centerY = stack.centerYAnchor.constraint(equalTo: view.safeAreaLayoutGuide.centerYAnchor)
        centerY.priority = .defaultHigh
        NSLayoutConstraint.activate([
            backdrop.widthAnchor.constraint(equalToConstant: 72),
            backdrop.heightAnchor.constraint(equalToConstant: 72),
            pickerView.centerXAnchor.constraint(equalTo: backdrop.centerXAnchor),
            pickerView.centerYAnchor.constraint(equalTo: backdrop.centerYAnchor),
            pickerView.widthAnchor.constraint(equalToConstant: 72),
            pickerView.heightAnchor.constraint(equalToConstant: 72),
            centerY,
            stack.leadingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.leadingAnchor, constant: 24),
            stack.trailingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.trailingAnchor, constant: -24),
            stack.topAnchor.constraint(greaterThanOrEqualTo: view.safeAreaLayoutGuide.topAnchor, constant: 20),
            stack.bottomAnchor.constraint(lessThanOrEqualTo: view.safeAreaLayoutGuide.bottomAnchor, constant: -20),
        ])
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        guard !didAutoTrigger, !didFinish else { return }
        didAutoTrigger = true
        guard let button = pickerView.subviews.compactMap({ $0 as? UIButton }).first else {
            return handleUnavailable()
        }
        if opensAutomatically {
            guard preparePicker() else { return handleUnavailable() }
            button.sendActions(for: .touchUpInside)
        }
        button.addAction(UIAction { [weak self] _ in
            guard let self, !self.preparePicker() else { return }
            self.handleUnavailable()
        }, for: .touchUpInside)
    }

    func drainingBroadcast(_ draining: Bool) {
        if draining { captionLabel.text = "\(strings.retry)\n\(strings.caption)" }
        pickerView.isUserInteractionEnabled = !draining
    }

    func dismissPicker() {
        finishOnce(nil, dismiss: true)
    }

    func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
        finishOnce(onCancel, dismiss: false)
    }

    private func handleCancel() { finishOnce(onCancel, dismiss: true) }
    private func handleUnavailable() { finishOnce(onUnavailable, dismiss: true) }

    private func finishOnce(_ callback: (@MainActor () -> Void)?, dismiss shouldDismiss: Bool) {
        guard !didFinish else { return }
        didFinish = true
        if shouldDismiss {
            if let coordinator = transitionCoordinator, isBeingPresented {
                coordinator.animate(alongsideTransition: nil) { [weak self] _ in self?.dismiss(animated: true) }
            } else {
                dismiss(animated: true)
            }
        }
        callback?()
    }
}
#endif
